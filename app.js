"use strict";
/* ============================================================
   eWiShare — app logic.
   Two modes, same pages, nothing faked:
   - Server mode: server.js is running (your device or a Node host).
     Rooms, chat, codes, passwords, files, films, people and
     blocking are real and shared between devices and countries.
   - Local mode: static hosting such as GitHub Pages. Everything
     works on this device only — the app says so, honestly.
   ============================================================ */

var S = {
  server: false,          /* true when /api/health answers {ok:true} */
  me: null,               /* {id, name} from the server session */
  kind: "files",
  rooms: [],              /* room summaries */
  detail: null,          /* open room detail {room, members, files, messages} */
  localRooms: [],         /* local-mode rooms (this device only) */
  playingId: null,
  chatTimer: null,
  lastMsgTs: null,
  unread: 0
};

function $(id) { return document.getElementById(id); }

/* ---------- session & name ---------- */
function myName() { return $("nameInput").value.trim(); }

function api(path, options) {
  options = options || {};
  options.headers = { "Content-Type": "application/json" };
  return fetch(path, options).then(function (res) {
    return res.json().catch(function () { return {}; }).then(function (body) {
      if (!res.ok) throw new Error(body.error || "Request failed (" + res.status + ")");
      return body;
    });
  });
}
function ensureSession() {
  if (!S.server) return Promise.resolve();
  var name = myName();
  if (!name) return Promise.reject(new Error("Write your name first — the host sees who joined."));
  if (S.me && S.me.name === name) return Promise.resolve();
  return api("api/session", { method: "POST", body: JSON.stringify({ name: name }) })
    .then(function (me) { S.me = me; $("menuBtn").dataset.initial = (me.name[0] || "?").toUpperCase(); });
}

/* ---------- rooms ---------- */
function localSummary(d) {
  return {
    id: d.room.id, code: d.room.code, name: d.room.name, kind: d.room.kind,
    hostName: d.room.hostName, isHost: true, downloadsEnabled: d.room.downloadsEnabled,
    fileCount: d.files.length, memberCount: 0
  };
}
function refreshRooms() {
  if (S.server) {
    if (!myName() && !S.me) { S.rooms = []; renderRooms(); return Promise.resolve(); }
    return ensureSession()
      .then(function () { return api("api/rooms"); })
      .then(function (rooms) { S.rooms = rooms; renderRooms(); })
      .catch(function (e) { Toast.error(esc(e.message)); });
  }
  S.rooms = S.localRooms.map(localSummary);
  renderRooms();
  return Promise.resolve();
}
function openRoom(id, goTo) {
  var done = function (detail) {
    S.detail = detail;
    S.lastMsgTs = detail.messages && detail.messages.length
      ? detail.messages[detail.messages.length - 1].ts : null;
    S.unread = 0; updateChatBadge();
    renderAll();
    showPage(goTo || (detail.room.kind === "film" ? "film" : "chat"));
    startChatPolling();
    Toast.ok("You are in <b>" + esc(detail.room.name) + "</b>.");
  };
  if (S.server) {
    return ensureSession()
      .then(function () { return api("api/rooms/" + encodeURIComponent(id)); })
      .then(done)
      .catch(function (e) { Toast.error(esc(e.message)); });
  }
  var found = S.localRooms.filter(function (d) { return d.room.id === id; })[0];
  if (!found) { Toast.error("That room is not on this device."); return Promise.resolve(); }
  done(found);
  return Promise.resolve();
}
function refreshDetail() {
  if (!S.detail) return Promise.resolve();
  if (!S.server) { renderAll(); return Promise.resolve(); }
  return api("api/rooms/" + encodeURIComponent(S.detail.room.id))
    .then(function (d) { S.detail = d; renderAll(); })
    .catch(function (e) {
      Toast.error(esc(e.message));
      if (String(e.message).indexOf("not in this room") > -1 ||
          String(e.message).indexOf("blocked") > -1 ||
          String(e.message).indexOf("no longer exists") > -1) {
        S.detail = null; stopChatPolling(); renderAll();
      }
    });
}

/* ---------- create / join ---------- */
$("createBtn").addEventListener("click", function () {
  var name = myName(), roomName = $("roomName").value.trim();
  var password = $("roomPassword").value;
  $("createErr").textContent = "";
  if (!name) { $("createErr").textContent = "Write your name first — the host list shows who joined."; return; }
  if (!roomName) { $("createErr").textContent = "Give the room a name."; return; }

  if (S.server) {
    $("createBtn").disabled = true;
    ensureSession()
      .then(function () {
        return api("api/rooms", { method: "POST", body: JSON.stringify({ name: roomName, kind: S.kind, password: password }) });
      })
      .then(function (room) {
        $("roomName").value = ""; $("roomPassword").value = "";
        Toast.ok("Room <b>" + esc(room.name) + "</b> created. Join code: <b>" + room.code + "</b>" +
          (password ? " (plus the password you set)." : " — give it to whoever should join."));
        return refreshRooms().then(function () { return openRoom(room.id); });
      })
      .catch(function (e) { $("createErr").textContent = e.message; })
      .then(function () { $("createBtn").disabled = false; });
  } else {
    var detail = {
      room: { id: uid(), code: makeCode(), name: roomName, kind: S.kind,
        hostName: name, isHost: true, downloadsEnabled: false },
      members: [], memberCount: 0, files: [], messages: [], password: password
    };
    S.localRooms.unshift(detail);
    $("roomName").value = ""; $("roomPassword").value = "";
    Toast.info("Room <b>" + esc(roomName) + "</b> created on <b>this device</b>. Code: <b>" +
      detail.room.code + "</b>. In local mode other devices cannot join — run <b>node server.js</b> for that (see Help).");
    refreshRooms().then(function () { openRoom(detail.room.id); });
  }
});

$("joinBtn").addEventListener("click", function () {
  var name = myName(), code = normalizeCode($("joinCode").value);
  var password = $("joinPassword").value;
  $("joinErr").textContent = "";
  if (!name) { $("joinErr").textContent = "Write your name first — the host sees who joined."; return; }
  if (!code) { $("joinErr").textContent = "Enter the room code the host gave you."; return; }

  if (S.server) {
    $("joinBtn").disabled = true;
    ensureSession()
      .then(function () {
        return api("api/rooms/join", { method: "POST", body: JSON.stringify({ code: code, password: password }) });
      })
      .then(function (room) {
        $("joinCode").value = ""; $("joinPassword").value = "";
        Toast.ok("You joined <b>" + esc(room.name) + "</b>.");
        return refreshRooms().then(function () { return openRoom(room.id); });
      })
      .catch(function (e) { $("joinErr").textContent = e.message; })
      .then(function () { $("joinBtn").disabled = false; });
  } else {
    var found = S.localRooms.filter(function (d) { return normalizeCode(d.room.code) === code; })[0];
    if (!found) {
      $("joinErr").textContent = "No room with that code on this device. In local mode (GitHub Pages) rooms live on one device only — the host must run node server.js so other people can join.";
      return;
    }
    if (found.password && found.password !== password) { $("joinErr").textContent = "Wrong room password."; return; }
    Toast.ok("You are in <b>" + esc(found.room.name) + "</b>.");
    openRoom(found.room.id);
  }
});

/* ---------- uploads ---------- */
function setProgressRow(file, fraction, speed) {
  var row = $("q-" + file._qid);
  if (!row) return;
  var pct = Math.round(fraction * 100);
  row.querySelector(".bar-fill").style.width = pct + "%";
  row.querySelector(".q-pct").textContent = pct + "%";
  if (speed) row.querySelector(".q-meta").textContent = speed;
}
function progressRow(file) {
  file._qid = uid();
  var row = document.createElement("div");
  row.className = "glass progress";
  row.id = "q-" + file._qid;
  row.innerHTML =
    '<div class="p-row"><span><svg class="t-ic" style="width:16px;height:16px;color:var(--accent)"><use href="#i-send-f"/></svg> ' +
    esc(file.name) + '</span><span class="q-meta" style="color:var(--dim)">starting…</span>' +
    '<span class="q-pct" style="color:var(--accent)">0%</span></div>' +
    '<div class="bar"><div class="bar-fill"></div></div>';
  $("fileQueue").appendChild(row);
}
function uploadOne(file, kind) {
  if (!S.detail) return Promise.reject(new Error("Open a room first, then upload."));
  if (file.size === 0) return Promise.reject(new Error("“" + file.name + "” is empty (0 bytes)."));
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
    progressRow(file);
    var xhr = new XMLHttpRequest();
    var url = "api/rooms/" + encodeURIComponent(S.detail.room.id) +
      "/files?name=" + encodeURIComponent(file.name) + "&kind=" + kind;
    var t0 = Date.now(), loaded0 = 0;
    xhr.open("POST", url);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.upload.onprogress = function (e) {
      if (!e.lengthComputable) return;
      var dt = (Date.now() - t0) / 1000;
      var speed = dt > 0.4 ? (e.loaded - loaded0) / dt : 0;
      loaded0 = e.loaded;
      setProgressRow(file, e.loaded / e.total, speed ? fmtSpeed(speed) : "");
    };
    xhr.onload = function () {
      var row = $("q-" + file._qid); if (row) row.remove();
      var body = {};
      try { body = JSON.parse(xhr.responseText); } catch (e) { /* empty */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body);
      else reject(new Error(body.error || "Upload failed (" + xhr.status + ")"));
    };
    xhr.onerror = function () {
      var row = $("q-" + file._qid); if (row) row.remove();
      reject(new Error("Upload failed — connection problem. Nothing was saved."));
    };
    xhr.send(file);
  });
}
function uploadFiles(fileList, kind) {
  var files = Array.prototype.slice.call(fileList);
  var chain = Promise.resolve();
  files.forEach(function (file) {
    chain = chain.then(function () { return uploadOne(file, kind); })
      .then(function () {
        Toast.ok("Uploaded <b>" + esc(file.name) + "</b> (" + fmtBytes(file.size) + "). It is in the room now.");
      });
  });
  chain.then(function () { return refreshDetail(); })
    .then(function () { return refreshRooms(); })
    .catch(function (e) { Toast.error(esc(e.message)); refreshDetail(); });
}
$("sendInput").addEventListener("change", function (e) { uploadFiles(e.target.files, "file"); e.target.value = ""; });
$("filmInput").addEventListener("change", function (e) { uploadFiles(e.target.files, "film"); e.target.value = ""; });

/* drag & drop */
[["sendDrop", "sendInput"], ["filmDrop", "filmInput"]].forEach(function (pair) {
  var zone = $(pair[0]), input = $(pair[1]);
  if (!zone) return;
  ["dragenter", "dragover"].forEach(function (ev) {
    zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.add("drag"); });
  });
  ["dragleave", "drop"].forEach(function (ev) {
    zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.remove("drag"); });
  });
  zone.addEventListener("drop", function (e) {
    var files = e.dataTransfer && e.dataTransfer.files;
    if (files && files.length) uploadFiles(files, pair[1] === "filmInput" ? "film" : "file");
  });
  zone.addEventListener("click", function () { input.click(); });
});

/* ---------- chat ---------- */
function chatMessages() { return S.detail && S.detail.messages ? S.detail.messages : []; }
function renderChat() {
  var log = $("chatLog");
  var msgs = chatMessages();
  if (!S.detail) {
    log.innerHTML = '<div class="chat-empty"><svg><use href="#i-chat"/></svg>Open a room first — then everyone in it can talk here.</div>';
    return;
  }
  if (!msgs.length) {
    log.innerHTML = '<div class="chat-empty"><svg><use href="#i-chat"/></svg>No messages yet.<br>Messages live in the room while it exists.</div>';
    return;
  }
  var atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  var meId = S.server && S.me ? S.me.id : "local-me";
  log.innerHTML = msgs.map(function (m) {
    var mine = m.userId === meId;
    return '<div class="msg ' + (mine ? "mine" : "peer") + (m.host ? " msg-host" : "") + '">' +
      '<div class="msg-b">' + esc(m.text) + "</div>" +
      '<div class="msg-meta"><span>' + esc(m.name) + (m.host ? ' <span class="tag-host">· host</span>' : "") +
      "</span><span>" + new Date(m.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + "</span></div></div>";
  }).join("");
  if (atBottom) log.scrollTop = log.scrollHeight;
}
function sendChat(text) {
  if (!S.detail) { Toast.warn("Open a room first."); return; }
  var me = myName() || (S.me && S.me.name) || "me";
  var temp = { id: uid(), userId: S.server && S.me ? S.me.id : "local-me", name: me, text: text, ts: new Date().toISOString() };
  if (!S.server) {
    S.detail.messages.push(temp);
    renderChat();
    return;
  }
  chatMessages().push(temp);
  renderChat();
  api("api/rooms/" + encodeURIComponent(S.detail.room.id) + "/messages", {
    method: "POST", body: JSON.stringify({ text: text })
  }).catch(function (e) {
    Toast.error(esc(e.message));
    refreshDetail();
  });
}
$("chatForm").addEventListener("submit", function (e) {
  e.preventDefault();
  var input = $("chatInput"), text = input.value.trim();
  if (text) { sendChat(text); input.value = ""; }
});

function startChatPolling() {
  stopChatPolling();
  if (!S.server) return;
  S.chatTimer = setInterval(pollChat, 3000);
  pollChat();
}
function stopChatPolling() {
  if (S.chatTimer) { clearInterval(S.chatTimer); S.chatTimer = null; }
}
function pollChat() {
  if (!S.server || !S.detail || document.hidden) return;
  api("api/rooms/" + encodeURIComponent(S.detail.room.id) + "/messages" +
      (S.lastMsgTs ? "?since=" + encodeURIComponent(S.lastMsgTs) : ""))
    .then(function (msgs) {
      if (!msgs.length) return;
      var known = chatMessages();
      msgs.forEach(function (m) {
        if (!known.some(function (k) { return k.id === m.id; })) {
          known.push(m);
          if (m.ts > S.lastMsgTs) S.lastMsgTs = m.ts;
          if (m.userId !== (S.me ? S.me.id : "") && activePage !== "chat") { S.unread++; updateChatBadge(); }
        }
      });
      if (chatMessages().length > 500) S.detail.messages = chatMessages().slice(-500);
      if (activePage === "chat") renderChat();
    })
    .catch(function (e) { /* transient network problems are silent; fatal ones surface in refreshDetail */ });
}
document.addEventListener("visibilitychange", function () { if (!document.hidden) pollChat(); });
function updateChatBadge() {
  [["chatBadgeRail"], ["chatBadgeTab"]].forEach(function (pair) {
    var el = $(pair[0]); if (!el) return;
    el.hidden = S.unread === 0;
    el.textContent = S.unread > 99 ? "99+" : S.unread;
  });
}

/* ---------- rendering ---------- */
var activePage = "rooms";
function showPage(id) {
  activePage = id;
  document.querySelectorAll(".rail-btn, .tab-btn").forEach(function (b) {
    b.classList.toggle("active", b.dataset.page === id);
  });
  document.querySelectorAll(".page").forEach(function (p) {
    p.hidden = p.id !== "page-" + id;
  });
  if (id === "chat") { S.unread = 0; updateChatBadge(); renderChat(); }
  if (id === "film") renderFilms();
  if ((id === "send" || id === "film" || id === "people") && S.detail) refreshDetail();
  window.scrollTo({ top: 0, behavior: "smooth" });
}
document.querySelectorAll(".rail-btn, .tab-btn").forEach(function (b) {
  b.addEventListener("click", function () { showPage(b.dataset.page); });
});
document.querySelectorAll("[data-kind]").forEach(function (b) {
  b.addEventListener("click", function () {
    S.kind = b.dataset.kind;
    document.querySelectorAll("[data-kind]").forEach(function (x) { x.classList.toggle("active", x === b); });
  });
});

function roomBarHtml(host) {
  if (!S.detail) {
    return '<div class="rb-row"><div class="rb-name"><svg><use href="#i-wifi-off"/></svg>No room open</div>' +
      '<span class="meta">Create or join one first.</span>' +
      '<button class="ghost" data-act="goRooms"><svg><use href="#i-rooms"/></svg>Go to Rooms</button></div>';
  }
  var r = S.detail.room;
  var toggle = r.isHost
    ? '<label class="switch"><input type="checkbox" data-act="downloads"' + (r.downloadsEnabled ? " checked" : "") +
      '><span class="track"><span class="knob"></span></span>Allow downloads</label>'
    : '<span class="meta">Downloads are <strong style="color:var(--text)">' + (r.downloadsEnabled ? "ON" : "OFF") +
      "</strong> — set by the host.</span>";
  return '<div class="rb-row">' +
    '<div class="grow" style="min-width:0">' +
    '<div class="rb-name"><svg><use href="#' + (r.kind === "film" ? "i-film" : "i-rooms") + '"/></svg>' +
    "<span>" + esc(r.name) + "</span>" +
    (r.isHost ? ' <span class="badge ok"><svg style="width:11px;height:11px"><use href="#i-crown"/></svg>you host</span>' : "") +
    "</div>" +
    '<div class="meta">Code <b class="rb-code" data-act="copyCode">' + esc(r.code) + "</b> · host " + esc(r.hostName) +
    " · " + (S.detail.memberCount || 0) + " joined · downloads " + (r.downloadsEnabled ? "ON" : "OFF") +
    " · " + (S.detail.fileCount != null ? S.detail.fileCount : S.detail.files.length) + " files</div></div>" +
    '<span class="actions">' +
    '<button class="ghost" data-act="refresh"><svg><use href="#i-refresh"/></svg>Refresh</button>' +
    '<button class="ghost" data-act="roomMenu"><svg><use href="#i-dots"/></svg>More</button>' +
    "</span></div>" +
    '<div class="rb-row"><div class="row">' + toggle + '<span class="meta">' +
    (r.downloadsEnabled ? "Everyone in the room can download."
      : "No download button for anyone — films still play.") + "</span></div></div>";
}
function renderRoomBars() {
  var html = roomBarHtml();
  ["chatRoomBar", "sendRoomBar", "filmRoomBar", "peopleRoomBar"].forEach(function (id) {
    var el = $(id);
    if (el) el.innerHTML = html;
  });
  var pill = $("roomPill");
  if (S.detail) {
    pill.hidden = false;
    $("roomPillCode").textContent = S.detail.room.code;
  } else pill.hidden = true;
  /* room "More" menu — attach once per freshly-rendered button */
  document.querySelectorAll("[data-act=roomMenu]").forEach(function (mb) {
    Dropdown.attach(mb, [
      { label: "Copy join code", icon: "#i-copy", onClick: function () {
        var r = S.detail && S.detail.room;
        if (r) copyText(r.code, "Room code <b>" + esc(r.code) + "</b> copied.");
      } },
      { label: "Copy invite text", icon: "#i-send", onClick: function () {
        var r = S.detail && S.detail.room;
        if (r) copyText("Join my eWiShare room \u201c" + r.name + "\u201d \u2014 code: " + r.code +
          " at " + location.origin + location.pathname, "Invite text copied \u2014 paste it to your people.");
      } },
      { sep: true },
      { label: "Change room", icon: "#i-rooms", onClick: function () { showPage("rooms"); } },
      (function () {
        var r = S.detail && S.detail.room;
        return r && r.isHost
          ? { label: "Delete this room", icon: "#i-trash", danger: true, onClick: function () { deleteRoomFlow(r.id); } }
          : { label: "Leave this room", icon: "#i-logout", danger: true, onClick: function () { leaveRoom(r.id); } };
      })(),
      (function () {
        var r = S.detail && S.detail.room;
        return r && r.isHost
          ? { label: "Clear chat (host)", icon: "#i-trash", danger: true, onClick: clearChatFlow }
          : null;
      })()
    ].filter(function (x) { return x; }));
  });
}

function fileRowHtml(f) {
  var r = S.detail.room;
  var isVideo = f.kind === "film" || (f.contentType || "").indexOf("video/") === 0;
  var buttons = "";
  if (isVideo && f.url) {
    buttons += '<button class="btn btn-sm" data-act="watch" data-id="' + f.id + '"><svg><use href="#i-play"/></svg>Watch</button>';
  }
  if (r.downloadsEnabled && f.url) {
    var href = S.server ? f.url + "?download=1" : f.url;
    buttons += '<a class="ghost" href="' + esc(href) + '" download="' + esc(f.name) + '"><svg><use href="#i-download"/></svg>Download</a>';
  }
  if (r.isHost || f.mine) {
    buttons += '<button class="ghost danger" data-act="deleteFile" data-id="' + f.id + '"><svg><use href="#i-trash"/></svg>Delete</button>';
  }
  return "<li><span class='fic" + (isVideo ? " film" : "") + "'><svg><use href='#" + (isVideo ? "i-film" : "i-doc") + "'/></svg></span>" +
    '<div class="grow"><strong>' + esc(f.name) + "</strong>" +
    '<div class="meta">' + fmtBytes(f.size) +
    (f.createdAt ? " · " + new Date(f.createdAt).toLocaleString() : "") +
    (f.mine ? " · uploaded by you" : "") + "</div></div>" +
    '<span class="actions">' + buttons + "</span></li>";
}

function renderRooms() {
  var empty = $("roomsEmpty");
  empty.hidden = S.rooms.length > 0;
  if (!S.rooms.length) { $("roomsList").innerHTML = ""; return; }
  $("roomsList").innerHTML = S.rooms.map(function (r) {
    var buttons = '<button class="btn btn-sm" data-act="open" data-id="' + r.id + '">Open</button>';
    if (r.isHost) {
      buttons += '<button class="ghost danger" data-act="deleteRoom" data-id="' + r.id + '">Delete</button>';
    } else {
      buttons += '<button class="ghost" data-act="leave" data-id="' + r.id + '">Leave</button>';
    }
    return "<li><span class='fic" + (r.kind === "film" ? " film" : "") + "'><svg><use href='#" + (r.kind === "film" ? "i-film" : "i-rooms") + "'/></svg></span>" +
      '<div class="grow"><strong>' + esc(r.name) + "</strong>" +
      (r.isHost ? ' <span class="badge ok"><svg style="width:11px;height:11px"><use href="#i-crown"/></svg>you host</span>' : "") +
      '<div class="meta">Code <span class="mono">' + esc(r.code) + "</span> · " +
      (r.isHost ? "you host" : "hosted by " + esc(r.hostName)) + " · " +
      r.fileCount + " file" + (r.fileCount === 1 ? "" : "s") + " · " + r.memberCount + " joined · downloads " +
      (r.downloadsEnabled ? "ON" : "OFF") + "</div></div>" +
      '<span class="actions">' + buttons + "</span></li>";
  }).join("");
}

function renderFiles() {
  var files = S.detail ? S.detail.files.filter(function (f) { return f.kind !== "film"; }) : [];
  var empty = $("sendEmpty");
  empty.hidden = files.length > 0;
  empty.innerHTML = S.detail
    ? '<svg><use href="#i-doc"/></svg>Nothing here yet.'
    : '<svg><use href="#i-wifi-off"/></svg>Open a room first.';
  $("sendList").innerHTML = files.map(fileRowHtml).join("");
}

function renderFilms() {
  var films = S.detail ? S.detail.files.filter(function (f) { return f.kind === "film"; }) : [];
  var empty = $("filmEmpty");
  empty.hidden = films.length > 0;
  empty.innerHTML = S.detail
    ? '<svg><use href="#i-film"/></svg>No film hosted yet.'
    : '<svg><use href="#i-wifi-off"/></svg>Open a room first.';
  $("filmList").innerHTML = films.map(fileRowHtml).join("");
  var playing = films.filter(function (f) { return f.id === S.playingId; })[0] || films[0];
  if (playing && playing.url) {
    S.playingId = playing.id;
    var player = $("player");
    var wanted = new URL(playing.url, location.href).href;
    if (player.src !== wanted) player.src = playing.url;
    if (S.detail.room.downloadsEnabled) player.removeAttribute("controlsList");
    else player.setAttribute("controlsList", "nodownload noremoteplayback");
    $("playingName").textContent = playing.name;
    $("playingSize").textContent = fmtBytes(playing.size);
    $("playerWrap").hidden = false;
  } else {
    $("playerWrap").hidden = true;
    $("player").removeAttribute("src");
  }
}

function memberRowHtml(m, buttons) {
  return "<li><span class='fic" + (m.status === "blocked" ? " warn" : "") + "'><svg><use href='#" +
    (m.status === "blocked" ? "i-ban" : "i-people") + "'/></svg></span>" +
    '<div class="grow"><strong>' + esc(m.displayName) + (m.host ? ' <span class="badge ok"><svg style="width:11px;height:11px"><use href="#i-crown"/></svg>host</span>' : "") + "</strong>" +
    '<div class="meta">Joined ' + new Date(m.joinedAt).toLocaleString() + "</div></div>" +
    '<span class="actions">' + buttons + "</span></li>";
}
function renderPeople() {
  var box = $("peopleContent");
  if (!S.detail) {
    box.innerHTML = '<p class="empty"><svg><use href="#i-wifi-off"/></svg>Open a room first.</p>';
    return;
  }
  var d = S.detail;
  if (!d.room.isHost) {
    box.innerHTML = '<div class="glass card"><p class="sub" style="margin:0">You are in <strong style="color:var(--text)">' +
      esc(d.room.name) + "</strong> with " + d.memberCount + " joined. Only the host (" +
      esc(d.room.hostName) + ") can see the list and manage people.</p></div>";
    return;
  }
  var active = d.members.filter(function (m) { return m.status === "active"; });
  var removed = d.members.filter(function (m) { return m.status === "removed"; });
  var blocked = d.members.filter(function (m) { return m.status === "blocked"; });
  var html = '<h2 class="section"><svg><use href="#i-people"/></svg>In ' + esc(d.room.name) + " now (" + active.length + ")</h2>";
  if (!active.length) {
    html += '<p class="sub">Nobody has joined yet. Give them code <b class="mono">' + esc(d.room.code) + "</b>." +
      (S.server ? "" : " In local mode nobody else can join this device — run server.js for that.") + "</p>";
  } else {
    html += '<ul class="list">' + active.map(function (m) {
      return memberRowHtml(m,
        '<button class="ghost" data-act="member" data-status="removed" data-id="' + m.id + '">Remove</button>' +
        '<button class="ghost danger" data-act="member" data-status="blocked" data-id="' + m.id + '"><svg><use href="#i-ban"/></svg>Block</button>');
    }).join("") + "</ul>";
  }
  if (removed.length) {
    html += '<h2 class="section"><svg><use href="#i-user-x"/></svg>Removed (' + removed.length + ")</h2>" +
      '<p class="sub">They are out, but the code still works for them. Block to stop that.</p>' +
      '<ul class="list">' + removed.map(function (m) {
        return memberRowHtml(m,
          '<button class="ghost danger" data-act="member" data-status="blocked" data-id="' + m.id + '"><svg><use href="#i-ban"/></svg>Block</button>');
      }).join("") + "</ul>";
  }
  html += '<h2 class="section"><svg><use href="#i-ban"/></svg>Block list (' + blocked.length + ")</h2>";
  if (!blocked.length) html += '<p class="sub">Nobody is blocked from this room.</p>';
  else {
    html += '<ul class="list">' + blocked.map(function (m) {
      return memberRowHtml(m,
        '<button class="btn btn-sm" data-act="member" data-status="unblocked" data-id="' + m.id + '">Unblock</button>');
    }).join("") + "</ul>";
  }
  box.innerHTML = html;
}

function renderAll() {
  renderRoomBars();
  renderRooms();
  renderFiles();
  renderFilms();
  renderPeople();
  if (activePage === "chat") renderChat();
}

/* ---------- actions (event delegation) ---------- */
document.addEventListener("click", function (e) {
  var btn = e.target.closest ? e.target.closest("[data-act]") : null;
  if (!btn) return;
  var act = btn.dataset.act, id = btn.dataset.id;

  if (act === "goRooms") showPage("rooms");
  else if (act === "copyCode" || btn.id === "roomPill") {
    var code = S.detail ? S.detail.room.code : "";
    if (code) copyText(code, "Room code <b>" + code + "</b> copied.");
  }
  else if (act === "refresh") refreshDetail().then(refreshRooms);
  else if (act === "open") openRoom(id);
  else if (act === "watch") { S.playingId = id; renderFilms(); $("player").play().catch(function () {}); }
  else if (act === "deleteFile") deleteFileFlow(btn, id);
  else if (act === "deleteRoom") deleteRoomFlow(id);
  else if (act === "leave") leaveRoom(id);
  else if (act === "member") {
    api("api/rooms/" + encodeURIComponent(S.detail.room.id) + "/members/" + encodeURIComponent(id),
      { method: "POST", body: JSON.stringify({ status: btn.dataset.status }) })
      .then(function () {
        Toast.ok(btn.dataset.status === "blocked" ? "Blocked. The code no longer works for them."
          : btn.dataset.status === "removed" ? "Removed from the room."
          : "Unblocked. They can join with the code again.");
        return refreshDetail().then(refreshRooms);
      })
      .catch(function (err) { Toast.error(esc(err.message)); });
  }
});

document.addEventListener("change", function (e) {
  var box = e.target.closest ? e.target.closest("[data-act=downloads]") : null;
  if (!box || !S.detail) return;
  var enabled = box.checked;
  var done = function () {
    S.detail.room.downloadsEnabled = enabled;
    Toast.ok(enabled
      ? "Downloads are <b>ON</b>. Everyone in the room now sees a download button."
      : "Downloads are <b>OFF</b>. No download button for anyone; films can still be watched.");
    renderAll();
    refreshRooms();
  };
  if (S.server) {
    api("api/rooms/" + encodeURIComponent(S.detail.room.id) + "/downloads",
        { method: "POST", body: JSON.stringify({ enabled: enabled }) })
      .then(done)
      .catch(function (err) { Toast.error(esc(err.message)); renderAll(); });
  } else done();
});

function copyText(text, okMsg) {
  var done = function () { Toast.ok(okMsg); };
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(done, function () { legacyCopy(text); done(); });
  } else { legacyCopy(text); done(); }
}
function legacyCopy(text) {
  var ta = document.createElement("textarea");
  ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
  document.body.appendChild(ta); ta.select();
  try { document.execCommand("copy"); } catch (e) { /* ignore */ }
  ta.remove();
}

function deleteFileFlow(btn, id) {
  var file = S.detail.files.filter(function (f) { return f.id === id; })[0];
  Modal.confirm({
    title: "Delete this file?",
    text: "“" + esc(file ? file.name : id) + "” will be removed from the room immediately, for everyone. This cannot be undone.",
    okLabel: "Yes, delete it", danger: true
  }).then(function (yes) {
    if (!yes) return;
    if (S.server) {
      api("api/files/" + encodeURIComponent(id), { method: "DELETE" })
        .then(function () {
          Toast.ok("Deleted. It is gone from the room for everyone.");
          return refreshDetail().then(refreshRooms);
        })
        .catch(function (err) { Toast.error(esc(err.message)); });
    } else {
      if (file && file.url) URL.revokeObjectURL(file.url);
      S.detail.files = S.detail.files.filter(function (f) { return f.id !== id; });
      Toast.ok("Deleted from this device.");
      refreshDetail().then(refreshRooms);
    }
  });
}
function deleteRoomFlow(id) {
  var rid = id || (S.detail && S.detail.room.id);
  Modal.confirm({
    title: "Delete this room?",
    text: "The room, its files and its chat are deleted for everyone. This cannot be undone.",
    okLabel: "Yes, delete room", danger: true
  }).then(function (yes) {
    if (!yes) return;
    if (S.server) {
      api("api/rooms/" + encodeURIComponent(rid), { method: "DELETE" })
        .then(function () { afterRoomGone("Room and its files are deleted."); })
        .catch(function (err) { Toast.error(esc(err.message)); });
    } else {
      S.localRooms = S.localRooms.filter(function (d) { return d.room.id !== rid; });
      afterRoomGone("Room deleted from this device.");
    }
  });
}
function afterRoomGone(msg) {
  S.detail = null;
  stopChatPolling();
  Toast.ok(msg);
  showPage("rooms");
  refreshRooms();
  renderAll();
}
function leaveRoom(id) {
  api("api/rooms/" + encodeURIComponent(id) + "/leave", { method: "POST", body: "{}" })
    .then(function () {
      if (S.detail && S.detail.room.id === id) { S.detail = null; stopChatPolling(); }
      Toast.info("You left the room.");
      return refreshRooms();
    })
    .then(renderAll)
    .then(function () { showPage("rooms"); })
    .catch(function (err) { Toast.error(esc(err.message)); });
}
function clearChatFlow() {
  Modal.confirm({
    title: "Clear the chat?",
    text: "All messages in this room are removed for everyone. This cannot be undone.",
    okLabel: "Yes, clear chat", danger: true
  }).then(function (yes) {
    if (!yes) return;
    if (S.server) {
      api("api/rooms/" + encodeURIComponent(S.detail.room.id) + "/messages", { method: "DELETE" })
        .then(function () { S.detail.messages = []; S.lastMsgTs = null; renderChat(); Toast.ok("Chat cleared for everyone."); })
        .catch(function (err) { Toast.error(esc(err.message)); });
    } else {
      S.detail.messages = [];
      renderChat();
      Toast.ok("Chat cleared.");
    }
  });
}

/* ---------- header menu ---------- */
Dropdown.attach($("menuBtn"), [
  { label: "Help & hosting", icon: "#i-help", onClick: function () { showPage("help"); } },
  { label: "Terms & Conditions", icon: "#i-book", onClick: function () { window.open("terms.html", "_blank", "noopener"); } },
  { label: "Privacy Policy", icon: "#i-shield", onClick: function () { window.open("privacy.html", "_blank", "noopener"); } },
  { sep: true },
  { label: "About eWiShare", icon: "#i-info", onClick: function () {
    Modal.open({
      title: "About eWiShare", icon: "#i-logo",
      body: '<p class="sub" style="margin:0">eWiShare — rooms, chat, file sending and film hosting, run by you.<br><br>' +
        "Version <b>2.0</b> · PWA · zero dependencies · no trackers, no analytics, no third-party scripts.<br><br>" +
        "When the host runs <b>node server.js</b> on their own device, that device <em>is</em> the server — " +
        "nothing passes through anyone else. In local mode (static hosting) everything works on one device.<br><br>" +
        'eWiShare is a platform: what people share is their own responsibility. See the <a href="terms.html" style="color:var(--accent)">Terms</a>.</p>',
      actions: [{ label: "Close", class: "btn" }]
    });
  } },
  { label: "Sign out / reset me", icon: "#i-logout", danger: true, onClick: function () {
    Modal.confirm({
      title: "Reset your identity?",
      text: "Your name, session and local data on this device are cleared. Rooms on the server stay.",
      okLabel: "Reset", danger: true
    }).then(function (yes) {
      if (!yes) return;
      localStorage.removeItem("ew.name");
      if (S.server) document.cookie = "ewishare_token=; Max-Age=0; Path=/; SameSite=Lax";
      location.reload();
    });
  } }
]);
$("roomPill").addEventListener("click", function () {
  var code = S.detail ? S.detail.room.code : "";
  if (code) copyText(code, "Room code <b>" + code + "</b> copied.");
});

/* ---------- password eyes ---------- */
[["passEye", "roomPassword"], ["joinPassEye", "joinPassword"]].forEach(function (pair) {
  var btn = $(pair[0]), input = $(pair[1]);
  if (!btn) return;
  btn.addEventListener("click", function () {
    var hidden = input.type === "password";
    input.type = hidden ? "text" : "password";
    btn.innerHTML = '<svg><use href="#' + (hidden ? "i-eye-off" : "i-eye") + '"/></svg>';
  });
});

/* ---------- age gate ---------- */
function gateCheck() {
  try {
    return JSON.parse(localStorage.getItem("ew.consent.v1") || "null");
  } catch (e) { return null; }
}
function showAgeGate() {
  var gate = $("ageGate");
  gate.hidden = false;
  document.body.style.overflow = "hidden";
  $("gateGo").addEventListener("click", function () {
    if (!$("ageCheck").checked) {
      $("gateErr").textContent = "Please tick the box to confirm your age and accept the Terms and Privacy Policy.";
      return;
    }
    localStorage.setItem("ew.consent.v1", JSON.stringify({ v: 1, ok: true, ts: new Date().toISOString() }));
    gate.hidden = true;
    document.body.style.overflow = "";
  });
  $("gateExit").addEventListener("click", function () {
    gate.querySelector(".gate-card").innerHTML =
      '<div class="gate-badge"><svg><use href="#i-shield"/></svg></div>' +
      '<h2 style="margin:0 0 8px">Not old enough, or not agreed</h2>' +
      '<p class="sub">eWiShare cannot be used without confirming the age requirement and accepting the ' +
      'Terms &amp; Conditions and Privacy Policy. You can close this tab now.</p>';
  });
}

/* ---------- boot ---------- */
function boot() {
  var saved = null;
  try { saved = localStorage.getItem("ew.name"); } catch (e) { /* ignore */ }
  if (saved) $("nameInput").value = saved;
  $("nameInput").addEventListener("input", function () {
    try { localStorage.setItem("ew.name", this.value); } catch (e) { /* ignore */ }
  });

  var consent = gateCheck();
  if (!consent || !consent.ok) showAgeGate();

  /* service worker (PWA) — only in secure contexts */
  if ("serviceWorker" in navigator && (location.protocol === "https:" ||
      ["localhost", "127.0.0.1"].indexOf(location.hostname) > -1)) {
    navigator.serviceWorker.register("sw.js").catch(function () { /* offline features just stay off */ });
  }

  renderAll();
  showPage("rooms");

  fetch("api/health").then(function (res) { return res.ok ? res.json() : null; })
    .then(function (body) {
      S.server = !!(body && body.ok);
      updateModePill();
      if (S.server) {
        return api("api/me").then(function (me) {
          if (me && me.name) {
            $("nameInput").value = me.name;
            S.me = me;
            $("menuBtn").dataset.initial = (me.name[0] || "?").toUpperCase();
          }
          return refreshRooms();
        }).catch(function () { return refreshRooms(); });
      }
      return refreshRooms();
    })
    .catch(function () {
      S.server = false;
      updateModePill();
      refreshRooms();
    });
}
function updateModePill() {
  var dot = $("modeDot"), text = $("modeText");
  if (S.server) {
    dot.className = "dot ok";
    text.textContent = "Server mode — real rooms for everyone";
  } else {
    dot.className = "dot warn";
    text.textContent = "Local mode — this device only";
  }
  $("modePill").title = S.server
    ? "server.js is running: rooms, chat, files and films are shared between devices."
    : "Static hosting: rooms work on this device only. Run node server.js for the full version (see Help).";
  $("modePill").style.cursor = "pointer";
  $("modePill").onclick = function () { showPage("help"); };
  $("modeCard").innerHTML =
    '<h2><svg style="width:19px;height:19px;color:var(--accent)"><use href="#' + (S.server ? "i-server" : "i-wifi-off") + '"/></svg>' +
    "How this copy runs</h2>" +
    (S.server
      ? '<p class="sub" style="margin:0"><strong style="color:var(--ok)">Server mode.</strong> server.js is running — rooms, chat, files and films are real and shared. Give people the join code and they enter from any phone, computer or country.</p>'
      : '<p class="sub" style="margin:0"><strong style="color:var(--warn)">Local mode</strong> (static hosting such as GitHub Pages). Rooms, chat, files and films work on <em>this device only</em>. For other people to join, the host runs <b>node server.js</b> — your device becomes the server. See “Your device as the server” below.');
}
boot();
