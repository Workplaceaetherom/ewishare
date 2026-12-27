"use strict";
/* Ewishare — complete site.
   Two modes, same pages:
   - Server mode: server.js is running (Node host or your own machine).
     Rooms, codes, passwords, files, films, people and blocking are real
     and shared between devices and countries.
   - Local mode: static hosting such as GitHub Pages. Everything works on
     this device only, because static hosting has no backend.
   The mode is detected by asking the server; nothing is faked either way. */

var S = {
  server: false, sessionName: "", kind: "files",
  rooms: [], detail: null, localRooms: [], playingId: null
};

function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
function formatBytes(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1073741824) return (bytes / 1048576).toFixed(2) + " MB";
  return (bytes / 1073741824).toFixed(2) + " GB";
}
function notice(msg) {
  $("notice").textContent = msg || "";
  $("notice").hidden = !msg;
  if (msg) $("errorBox").hidden = true;
}
function fail(msg) {
  $("errorBox").textContent = msg || "";
  $("errorBox").hidden = !msg;
}
function myName() { return $("nameInput").value.trim(); }
function makeCode() {
  var alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789", out = "";
  var bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  for (var i = 0; i < 6; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}
function uid() {
  return crypto.randomUUID ? crypto.randomUUID()
    : "id-" + Date.now() + "-" + Math.random().toString(16).slice(2);
}

/* ---------- server calls ---------- */
function api(path, options) {
  options = options || {};
  options.headers = { "Content-Type": "application/json" };
  return fetch(path, options).then(function (res) {
    return res.json().catch(function () { return {}; }).then(function (body) {
      if (!res.ok) throw new Error(body.error || ("Request failed (" + res.status + ")"));
      return body;
    });
  });
}
function ensureSession() {
  if (!S.server) return Promise.resolve();
  var name = myName();
  if (!name) return Promise.reject(new Error("Write your name first — the host sees who joined."));
  if (S.sessionName === name) return Promise.resolve();
  return api("api/session", {
    method: "POST", body: JSON.stringify({ name: name })
  }).then(function () { S.sessionName = name; });
}

/* ---------- rooms ---------- */
function localSummary(d) {
  return {
    id: d.room.id, code: d.room.code, name: d.room.name, kind: d.room.kind,
    hostName: d.room.hostName, isHost: true,
    downloadsEnabled: d.room.downloadsEnabled,
    fileCount: d.files.length, memberCount: 0
  };
}
function refreshRooms() {
  if (S.server) {
    if (!myName() && !S.sessionName) { S.rooms = []; renderRooms(); return Promise.resolve(); }
    return ensureSession()
      .then(function () { return api("api/rooms"); })
      .then(function (rooms) { S.rooms = rooms; renderRooms(); })
      .catch(function (e) { fail(e.message); });
  }
  S.rooms = S.localRooms.map(localSummary);
  renderRooms();
  return Promise.resolve();
}
function openRoom(id, goTo) {
  fail("");
  var done = function (detail) {
    S.detail = detail;
    renderAll();
    if (goTo) showPage(goTo);
    else showPage(detail.room.kind === "film" ? "film" : "send");
  };
  if (S.server) {
    return ensureSession()
      .then(function () { return api("api/rooms/" + encodeURIComponent(id)); })
      .then(done)
      .catch(function (e) { fail(e.message); });
  }
  var found = S.localRooms.filter(function (d) { return d.room.id === id; })[0];
  if (!found) { fail("That room is not on this device."); return Promise.resolve(); }
  done(found);
  return Promise.resolve();
}
function refreshDetail() {
  if (!S.detail) return Promise.resolve();
  if (!S.server) { renderAll(); return Promise.resolve(); }
  return api("api/rooms/" + encodeURIComponent(S.detail.room.id))
    .then(function (d) { S.detail = d; renderAll(); })
    .catch(function (e) { fail(e.message); });
}

$("createBtn").addEventListener("click", function () {
  fail(""); notice("");
  var name = myName(), roomName = $("roomName").value.trim();
  var password = $("roomPassword").value;
  if (!name) return fail("Write your name first — the host list shows who joined.");
  if (!roomName) return fail("Give the room a name.");
  if (S.server) {
    ensureSession()
      .then(function () {
        return api("api/rooms", { method: "POST", body: JSON.stringify({
          name: roomName, kind: S.kind, password: password }) });
      })
      .then(function (room) {
        $("roomName").value = ""; $("roomPassword").value = "";
        notice("Room \u201c" + room.name + "\u201d created. Join code: " + room.code +
          (password ? " (plus the password you set)." : ". Give that code to whoever should join."));
        return refreshRooms().then(function () { return openRoom(room.id); });
      })
      .catch(function (e) { fail(e.message); });
  } else {
    var detail = {
      room: { id: uid(), code: makeCode(), name: roomName, kind: S.kind,
        hostName: name, isHost: true, downloadsEnabled: false },
      members: [], memberCount: 0, files: [], password: password
    };
    S.localRooms.unshift(detail);
    $("roomName").value = ""; $("roomPassword").value = "";
    notice("Room \u201c" + roomName + "\u201d created on this device. Join code: " +
      detail.room.code + ". In local mode other devices cannot join — run server.js for that.");
    refreshRooms().then(function () { openRoom(detail.room.id); });
  }
});

$("joinBtn").addEventListener("click", function () {
  fail(""); notice("");
  var name = myName(), code = $("joinCode").value.trim().toUpperCase();
  var password = $("joinPassword").value;
  if (!name) return fail("Write your name first — the host sees who joined.");
  if (!code) return fail("Enter the room code the host gave you.");
  if (S.server) {
    ensureSession()
      .then(function () {
        return api("api/rooms/join", { method: "POST", body: JSON.stringify({
          code: code, password: password }) });
      })
      .then(function (room) {
        $("joinCode").value = ""; $("joinPassword").value = "";
        notice("You joined \u201c" + room.name + "\u201d.");
        return refreshRooms().then(function () { return openRoom(room.id); });
      })
      .catch(function (e) { fail(e.message); });
  } else {
    var found = S.localRooms.filter(function (d) { return d.room.code === code; })[0];
    if (!found) {
      return fail("No room with that code on this device. In local mode (GitHub Pages) " +
        "rooms live on one device only — the host must run server.js for other people to join.");
    }
    if (found.password && found.password !== password) return fail("Wrong room password.");
    notice("You are in \u201c" + found.room.name + "\u201d.");
    openRoom(found.room.id);
  }
});

/* ---------- uploads ---------- */
function setProgress(label, fraction) {
  $("progressWrap").hidden = fraction == null;
  if (fraction != null) {
    $("progressLabel").textContent = label;
    $("progressBar").style.width = Math.round(fraction * 100) + "%";
  }
}
function uploadOne(file, kind) {
  if (!S.detail) return Promise.reject(new Error("Open a room first, then upload."));
  if (file.size === 0) return Promise.reject(new Error("\u201c" + file.name + "\u201d is empty (0 bytes)."));
  if (!S.server) {
    S.detail.files.unshift({
      id: uid(), name: file.name, size: file.size,
      contentType: file.type || "application/octet-stream",
      kind: kind, mine: true, url: URL.createObjectURL(file),
      createdAt: new Date().toISOString()
    });
    renderAll();
    return Promise.resolve();
  }
  return new Promise(function (resolve, reject) {
    var xhr = new XMLHttpRequest();
    var url = "api/rooms/" + encodeURIComponent(S.detail.room.id) +
      "/files?name=" + encodeURIComponent(file.name) + "&kind=" + kind;
    xhr.open("POST", url);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.upload.onprogress = function (e) {
      if (e.lengthComputable) {
        setProgress("Uploading " + file.name + " — " + formatBytes(e.loaded) +
          " of " + formatBytes(e.total), e.loaded / e.total);
      }
    };
    xhr.onload = function () {
      setProgress(null, null);
      var body = {};
      try { body = JSON.parse(xhr.responseText); } catch (e) { /* keep empty */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body);
      else reject(new Error(body.error || ("Upload failed (" + xhr.status + ")")));
    };
    xhr.onerror = function () {
      setProgress(null, null);
      reject(new Error("Upload failed — connection problem. Nothing was saved."));
    };
    setProgress("Uploading " + file.name + " (" + formatBytes(file.size) + ")…", 0);
    xhr.send(file);
  });
}
function uploadFiles(fileList, kind) {
  fail(""); notice("");
  var files = Array.prototype.slice.call(fileList);
  var chain = Promise.resolve();
  files.forEach(function (file) {
    chain = chain.then(function () { return uploadOne(file, kind); })
      .then(function () {
        notice("Uploaded " + file.name + " (" + formatBytes(file.size) + "). It is in the room now.");
      });
  });
  chain.then(function () { return refreshDetail(); })
    .then(function () { return refreshRooms(); })
    .catch(function (e) { fail(e.message); refreshDetail(); });
}
$("sendInput").addEventListener("change", function (e) {
  uploadFiles(e.target.files, "file"); e.target.value = "";
});
$("filmInput").addEventListener("change", function (e) {
  uploadFiles(e.target.files, "film"); e.target.value = "";
});

/* ---------- rendering ---------- */
function showPage(id) {
  document.querySelectorAll(".nav").forEach(function (b) {
    b.classList.toggle("active", b.dataset.page === id);
  });
  document.querySelectorAll(".page").forEach(function (p) {
    p.hidden = p.id !== "page-" + id;
  });
}
document.querySelectorAll(".nav").forEach(function (b) {
  b.addEventListener("click", function () { showPage(b.dataset.page); });
});
document.querySelectorAll("[data-kind]").forEach(function (b) {
  b.addEventListener("click", function () {
    S.kind = b.dataset.kind;
    document.querySelectorAll("[data-kind]").forEach(function (x) {
      x.classList.toggle("active", x === b);
    });
  });
});

function roomBarHtml() {
  if (!S.detail) {
    return "<strong>No room open.</strong> <span class=\"meta\">Create or join one first.</span> " +
      "<button class=\"ghost\" data-act=\"goRooms\">Go to Rooms</button>";
  }
  var r = S.detail.room;
  var toggle = r.isHost
    ? "<label class=\"switch\"><input type=\"checkbox\" data-act=\"downloads\"" +
      (r.downloadsEnabled ? " checked" : "") + "> Allow downloads — " +
      (r.downloadsEnabled ? "ON" : "OFF") + "</label>"
    : "<span class=\"meta\">Downloads are <strong>" + (r.downloadsEnabled ? "ON" : "OFF") +
      "</strong> — set by the host.</span>";
  return "<div class=\"row spread\" style=\"margin-top:0\"><div class=\"grow\">" +
    "<strong>" + esc(r.name) + "</strong><div class=\"meta\">Join code " +
    "<span class=\"roomCode\">" + esc(r.code) + "</span> · host " + esc(r.hostName) +
    " · " + S.detail.memberCount + " joined</div></div>" +
    "<span class=\"actions\"><button class=\"ghost\" data-act=\"refresh\">Refresh</button>" +
    "<button class=\"ghost\" data-act=\"goRooms\">Change room</button></span></div>" +
    "<div class=\"row\">" + toggle + "<span class=\"meta\">" +
    (r.downloadsEnabled ? "Everyone in the room can download."
      : "No download button for anyone. Films still play.") + "</span></div>";
}

function fileRowHtml(f) {
  var r = S.detail.room;
  var isVideo = f.kind === "film" || (f.contentType || "").indexOf("video/") === 0;
  var buttons = "";
  if (isVideo && f.url) {
    buttons += "<button class=\"btn\" data-act=\"watch\" data-id=\"" + f.id + "\">Watch</button>";
  }
  if (r.downloadsEnabled && f.url) {
    var href = S.server ? f.url + "?download=1" : f.url;
    buttons += "<a class=\"ghost\" href=\"" + esc(href) + "\" download=\"" +
      esc(f.name) + "\">Download</a>";
  }
  if (r.isHost || f.mine) {
    buttons += "<button class=\"ghost danger\" data-act=\"deleteFile\" data-id=\"" +
      f.id + "\">Delete</button>";
  }
  return "<li><div class=\"grow\"><strong>" + esc(f.name) + "</strong>" +
    "<div class=\"meta\">" + formatBytes(f.size) +
    (f.createdAt ? " · " + new Date(f.createdAt).toLocaleString() : "") +
    (f.mine ? " · uploaded by you" : "") + "</div></div>" +
    "<span class=\"actions\">" + buttons + "</span></li>";
}

function renderRooms() {
  $("roomsEmpty").hidden = S.rooms.length > 0;
  $("roomsList").innerHTML = S.rooms.map(function (r) {
    var buttons = "<button class=\"btn\" data-act=\"open\" data-id=\"" + r.id + "\">Open</button>";
    if (r.isHost) {
      buttons += "<button class=\"ghost danger\" data-act=\"deleteRoom\" data-id=\"" +
        r.id + "\">Delete</button>";
    } else {
      buttons += "<button class=\"ghost\" data-act=\"leave\" data-id=\"" + r.id + "\">Leave</button>";
    }
    return "<li><div class=\"grow\"><strong>" + esc(r.name) + "</strong> " +
      "<span class=\"meta\">" + (r.kind === "film" ? "· film room" : "· file room") + "</span>" +
      "<div class=\"meta\">Code <span class=\"roomCode\">" + esc(r.code) + "</span> · " +
      (r.isHost ? "you host" : "hosted by " + esc(r.hostName)) + " · " +
      r.fileCount + " file" + (r.fileCount === 1 ? "" : "s") + " · " +
      r.memberCount + " joined · downloads " + (r.downloadsEnabled ? "ON" : "OFF") +
      "</div></div><span class=\"actions\">" + buttons + "</span></li>";
  }).join("");
}

function renderFiles() {
  var files = S.detail ? S.detail.files.filter(function (f) { return f.kind === "file"; }) : [];
  $("sendEmpty").hidden = files.length > 0;
  $("sendEmpty").textContent = S.detail ? "Nothing here yet." : "Open a room first.";
  $("sendList").innerHTML = files.map(fileRowHtml).join("");
}

function renderFilms() {
  var films = S.detail ? S.detail.files.filter(function (f) { return f.kind === "film"; }) : [];
  $("filmEmpty").hidden = films.length > 0;
  $("filmEmpty").textContent = S.detail ? "No film hosted yet." : "Open a room first.";
  $("filmList").innerHTML = films.map(fileRowHtml).join("");
  var playing = films.filter(function (f) { return f.id === S.playingId; })[0] || films[0];
  if (playing && playing.url) {
    S.playingId = playing.id;
    var player = $("player");
    var wanted = new URL(playing.url, location.href).href;
    if (player.src !== wanted) player.src = playing.url;
    if (S.detail.room.downloadsEnabled) player.removeAttribute("controlsList");
    else player.setAttribute("controlsList", "nodownload");
    $("playingName").textContent = playing.name;
    $("playingSize").textContent = formatBytes(playing.size);
    $("playerWrap").hidden = false;
  } else {
    $("playerWrap").hidden = true;
    $("player").removeAttribute("src");
  }
}

function memberRowHtml(m, buttons) {
  return "<li><div class=\"grow\"><strong>" + esc(m.displayName) + "</strong>" +
    "<div class=\"meta\">Joined " + new Date(m.joinedAt).toLocaleString() + "</div></div>" +
    "<span class=\"actions\">" + buttons + "</span></li>";
}
function renderPeople() {
  var box = $("peopleContent");
  if (!S.detail) { box.innerHTML = ""; return; }
  var d = S.detail;
  if (!d.room.isHost) {
    box.innerHTML = "<div class=\"card\"><p>You are in <strong>" + esc(d.room.name) +
      "</strong> with " + d.memberCount + " joined. Only the host (" +
      esc(d.room.hostName) + ") can see the list and manage people.</p></div>";
    return;
  }
  var active = d.members.filter(function (m) { return m.status === "active"; });
  var removed = d.members.filter(function (m) { return m.status === "removed"; });
  var blocked = d.members.filter(function (m) { return m.status === "blocked"; });
  var html = "<h2 class=\"section\">In " + esc(d.room.name) + " now (" + active.length + ")</h2>";
  if (!active.length) {
    html += "<p class=\"sub\">Nobody has joined yet. Give them code " + esc(d.room.code) + "." +
      (S.server ? "" : " In local mode nobody else can join this device — run server.js for that.") + "</p>";
  } else {
    html += "<ul class=\"list\">" + active.map(function (m) {
      return memberRowHtml(m,
        "<button class=\"ghost\" data-act=\"member\" data-status=\"removed\" data-id=\"" + m.id + "\">Remove</button>" +
        "<button class=\"ghost danger\" data-act=\"member\" data-status=\"blocked\" data-id=\"" + m.id + "\">Block</button>");
    }).join("") + "</ul>";
  }
  if (removed.length) {
    html += "<h2 class=\"section\">Removed (" + removed.length + ")</h2>" +
      "<p class=\"sub\">They are out, but the code still works for them. Block to stop that.</p>" +
      "<ul class=\"list\">" + removed.map(function (m) {
        return memberRowHtml(m,
          "<button class=\"ghost danger\" data-act=\"member\" data-status=\"blocked\" data-id=\"" + m.id + "\">Block</button>");
      }).join("") + "</ul>";
  }
  html += "<h2 class=\"section\">Block list (" + blocked.length + ")</h2>";
  if (!blocked.length) html += "<p class=\"sub\">Nobody is blocked from this room.</p>";
  else {
    html += "<ul class=\"list\">" + blocked.map(function (m) {
      return memberRowHtml(m,
        "<button class=\"btn\" data-act=\"member\" data-status=\"unblocked\" data-id=\"" + m.id + "\">Unblock</button>");
    }).join("") + "</ul>";
  }
  box.innerHTML = html;
}

function renderAll() {
  var bar = roomBarHtml();
  $("sendRoomBar").innerHTML = bar;
  $("filmRoomBar").innerHTML = bar;
  $("peopleRoomBar").innerHTML = bar;
  renderRooms(); renderFiles(); renderFilms(); renderPeople();
}

/* ---------- actions (event delegation) ---------- */
function armed(btn, label) {
  if (btn.dataset.armed) return true;
  btn.dataset.armed = "1";
  btn.textContent = label;
  setTimeout(function () { delete btn.dataset.armed; renderAll(); }, 4000);
  return false;
}
document.addEventListener("click", function (e) {
  var btn = e.target.closest ? e.target.closest("[data-act]") : null;
  if (!btn || btn.dataset.act === "downloads") return;
  var act = btn.dataset.act, id = btn.dataset.id;
  fail("");
  if (act === "goRooms") showPage("rooms");
  else if (act === "refresh") refreshDetail().then(refreshRooms);
  else if (act === "open") openRoom(id);
  else if (act === "watch") { S.playingId = id; renderFilms(); $("player").play().catch(function () {}); }
  else if (act === "deleteFile") {
    if (!armed(btn, "Yes, delete")) return;
    var file = S.detail.files.filter(function (f) { return f.id === id; })[0];
    var done = function () {
      notice("Deleted " + (file ? file.name : "file") + ". It is gone from the room.");
      return refreshDetail().then(refreshRooms);
    };
    if (S.server) {
      api("api/files/" + encodeURIComponent(id), { method: "DELETE" })
        .then(done).catch(function (err) { fail(err.message); });
    } else {
      if (file && file.url) URL.revokeObjectURL(file.url);
      S.detail.files = S.detail.files.filter(function (f) { return f.id !== id; });
      done();
    }
  }
  else if (act === "deleteRoom") {
    if (!armed(btn, "Yes, delete room")) return;
    var finish = function () {
      if (S.detail && S.detail.room.id === id) S.detail = null;
      notice("Room and its files are deleted.");
      refreshRooms(); renderAll();
    };
    if (S.server) {
      api("api/rooms/" + encodeURIComponent(id), { method: "DELETE" })
        .then(finish).catch(function (err) { fail(err.message); });
    } else {
      S.localRooms = S.localRooms.filter(function (d) { return d.room.id !== id; });
      finish();
    }
  }
  else if (act === "leave") {
    api("api/rooms/" + encodeURIComponent(id) + "/leave", { method: "POST", body: "{}" })
      .then(function () {
        if (S.detail && S.detail.room.id === id) S.detail = null;
        notice("You left the room.");
        return refreshRooms();
      })
      .then(renderAll)
      .catch(function (err) { fail(err.message); });
  }
  else if (act === "member") {
    var status = btn.dataset.status;
    api("api/rooms/" + encodeURIComponent(S.detail.room.id) + "/members/" +
        encodeURIComponent(id),
        { method: "POST", body: JSON.stringify({ status: status }) })
      .then(function () {
        notice(status === "blocked" ? "Blocked. The code no longer works for them."
          : status === "removed" ? "Removed from the room."
          : "Unblocked. They can join with the code again.");
        return refreshDetail().then(refreshRooms);
      })
      .catch(function (err) { fail(err.message); });
  }
});
document.addEventListener("change", function (e) {
  var box = e.target.closest ? e.target.closest("[data-act=downloads]") : null;
  if (!box || !S.detail) return;
  var enabled = box.checked;
  var done = function () {
    S.detail.room.downloadsEnabled = enabled;
    notice(enabled
      ? "Downloads are ON. Everyone in the room now sees a download button."
      : "Downloads are OFF. No download button for anyone; films can still be watched.");
    renderAll(); refreshRooms();
  };
  if (S.server) {
    api("api/rooms/" + encodeURIComponent(S.detail.room.id) + "/downloads",
        { method: "POST", body: JSON.stringify({ enabled: enabled }) })
      .then(done)
      .catch(function (err) { fail(err.message); renderAll(); });
  } else done();
});

/* ---------- start: detect server or local mode ---------- */
fetch("api/health").then(function (res) {
  return res.ok ? res.json() : null;
}).then(function (body) {
  S.server = !!(body && body.ok);
  $("modeBanner").innerHTML = S.server
    ? "<strong>Server mode.</strong> Rooms are real and shared — give people the code " +
      "and they join from any phone, computer or country."
    : "<strong>Local mode</strong> (static hosting such as GitHub Pages). Rooms, files " +
      "and films work on this device only. For other people to join, run " +
      "<span class=\"mono\">node server.js</span> or deploy this repo to a Node host — see Help.";
  if (S.server) {
    return api("api/me").then(function (me) {
      if (me && me.name) { $("nameInput").value = me.name; S.sessionName = me.name; }
    }).catch(function () { /* not signed in yet */ })
      .then(refreshRooms);
  }
  renderAll();
}).catch(function () {
  S.server = false;
  $("modeBanner").textContent = "Local mode. See Help for running the full server version.";
  renderAll();
});
renderAll();
