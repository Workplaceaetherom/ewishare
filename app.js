"use strict";
/* Ewishare — front-end application.
   Two modes, same pages:
   - Server mode: server.js is running (Node host or your own machine).
     Rooms, codes, passwords, files, films, people and blocking are real
     and shared between devices and countries.
   - Local mode: static hosting such as GitHub Pages. Everything works on
     this device only, persisted in IndexedDB, because static hosting has
     no backend.
   The mode is detected by asking the server; nothing is faked either way. */

/* ---------------- tiny helpers ---------------- */
var S = {
  server: false, sessionName: "", kind: "files",
  rooms: [], detail: null, localRooms: [], playingId: null,
  keys: new Map(), deferredInstall: null,
  chat: { messages: [], unread: 0, lastSeq: 0, timer: null, lastPoll: 0 }
};
var PAGE_IDS = ["rooms", "send", "film", "chat", "people", "help"];
var OVERLAYS = ["ovCreate", "ovJoin", "ovConfirm", "ovPass"];

function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
function icon(name, cls) {
  return '<svg class="ic ' + (cls || "") + '" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
}
function bigIcon(name) {
  return '<svg class="big-ic" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
}
function fmtBytes(b) {
  if (b == null) return "";
  if (b < 1024) return b + " B";
  if (b < 1048576) return (b / 1024).toFixed(1) + " KB";
  if (b < 1073741824) return (b / 1048576).toFixed(2) + " MB";
  return (b / 1073741824).toFixed(2) + " GB";
}
function fmtDate(iso) { return iso ? new Date(iso).toLocaleString() : ""; }
function fmtTime(iso) {
  if (!iso) return "";
  var d = new Date(iso);
  var t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? t : t + " · " + d.toLocaleDateString();
}
function uid() {
  return window.crypto && crypto.randomUUID ? crypto.randomUUID()
    : "id-" + Date.now() + "-" + Math.random().toString(16).slice(2);
}
function randCode() {
  var alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789", out = "";
  var bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  for (var i = 0; i < 6; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}
function genSecret(len) {
  var chars = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  var bytes = new Uint8Array(len || 18);
  crypto.getRandomValues(bytes);
  var out = "";
  for (var i = 0; i < bytes.length; i++) out += chars[bytes[i] % chars.length];
  return out;
}
function myName() { return $("nameInput").value.trim(); }
function saveNameLocally() {
  try { localStorage.setItem("ewishare.name", myName()); } catch (e) { /* private mode */ }
}
function loadNameLocally() {
  try { $("nameInput").value = localStorage.getItem("ewishare.name") || ""; } catch (e) { /* ignore */ }
}

/* ---------------- toasts ---------------- */
function toast(msg, kind, action) {
  kind = kind || "info";
  var box = $("toasts");
  while (box.children.length >= 4) box.removeChild(box.firstChild);
  var el = document.createElement("div");
  el.className = "toast " + kind;
  var ic = kind === "ok" ? "check" : kind === "err" ? "alert" : "info";
  el.innerHTML = icon(ic) + "<span>" + esc(msg) + "</span>";
  if (action) {
    var b = document.createElement("button");
    b.className = "btn small";
    b.type = "button";
    b.textContent = action.label;
    b.addEventListener("click", function () { action.fn(); el.remove(); });
    el.appendChild(b);
  }
  box.appendChild(el);
  requestAnimationFrame(function () { el.classList.add("show"); });
  setTimeout(function () {
    el.classList.remove("show");
    setTimeout(function () { el.remove(); }, 260);
  }, kind === "err" ? 9000 : 5000);
}

/* ---------------- modals ---------------- */
var confirmResolve = null;
var passResolve = null;

function openOverlay(id) {
  var o = $(id);
  o.hidden = false;
  requestAnimationFrame(function () { o.classList.add("open"); });
  var f = o.querySelector("input:not([type=checkbox]):not([type=hidden]), form, button.btn");
  if (f && f.focus) setTimeout(function () { f.focus(); }, 60);
}
function closeOverlay(id) {
  var o = $(id);
  o.classList.remove("open");
  setTimeout(function () { o.hidden = true; }, 190);
  if (id === "ovConfirm" && confirmResolve) { var r = confirmResolve; confirmResolve = null; r(false); }
  if (id === "ovPass" && passResolve) { var p = passResolve; passResolve = null; p(null); }
}
function closeAllOverlays() { OVERLAYS.forEach(function (id) { closeOverlay(id); }); }

function confirmBox(opts) {
  return new Promise(function (resolve) {
    $("confirmTitle").textContent = opts.title || "Confirm";
    $("confirmBody").innerHTML = opts.html || esc(opts.body || "");
    var okBtn = $("confirmOk");
    okBtn.textContent = opts.ok || "Confirm";
    okBtn.className = "btn" + (opts.danger ? " danger" : "");
    confirmResolve = resolve;
    openOverlay("ovConfirm");
  });
}
function askPassphrase(roomName) {
  return new Promise(function (resolve) {
    $("passRoom").textContent = roomName;
    $("passInput").value = "";
    passResolve = resolve;
    openOverlay("ovPass");
  });
}

document.querySelectorAll("[data-close]").forEach(function (b) {
  b.addEventListener("click", function () { closeOverlay(b.closest(".overlay").id); });
});
OVERLAYS.forEach(function (id) {
  $(id).addEventListener("click", function (e) { if (e.target === this) closeOverlay(id); });
});
$("confirmOk").addEventListener("click", function () {
  if (confirmResolve) { var r = confirmResolve; confirmResolve = null; r(true); }
  closeOverlay("ovConfirm");
});
$("confirmCancel").addEventListener("click", function () { closeOverlay("ovConfirm"); });
$("passForm").addEventListener("submit", function (e) {
  e.preventDefault();
  var v = $("passInput").value;
  if (!v) return;
  if (passResolve) { var r = passResolve; passResolve = null; r(v); }
  closeOverlay("ovPass");
});

document.addEventListener("keydown", function (e) {
  if (e.key !== "Escape") return;
  var open = OVERLAYS.filter(function (id) { return !$(id).hidden; });
  if (open.length) { closeOverlay(open[open.length - 1]); return; }
  closeAllMenus();
});

/* ---------------- dropdown menus ---------------- */
function closeAllMenus() {
  document.querySelectorAll(".menu.open").forEach(function (m) { m.classList.remove("open"); });
}
document.addEventListener("click", function (e) {
  if (e.target.closest && e.target.closest(".menu")) { closeAllMenus(); return; }
  var wrap = e.target.closest ? e.target.closest(".menu-wrap") : null;
  closeAllMenus();
  if (wrap) {
    var m = wrap.querySelector(".menu");
    if (m) m.classList.add("open");
    var btn = wrap.querySelector("[data-menu]");
    if (btn) btn.setAttribute("aria-expanded", "true");
  }
});

/* ---------------- eye / dice buttons ---------------- */
document.querySelectorAll("[data-eye]").forEach(function (b) {
  b.addEventListener("click", function () {
    var input = $(b.dataset.eye);
    if (!input) return;
    var show = input.type === "password";
    input.type = show ? "text" : "password";
    b.innerHTML = icon(show ? "eye-off" : "eye");
  });
});
document.querySelectorAll("[data-gen]").forEach(function (b) {
  b.addEventListener("click", function () {
    var input = $(b.dataset.gen);
    if (!input) return;
    input.value = genSecret(16);
    input.type = "text";
    toast("Generated a random secret. Copy it somewhere safe now.", "ok");
  });
});

/* ---------------- server API ---------------- */
function api(path, options) {
  options = options || {};
  options.headers = Object.assign({ "Content-Type": "application/json" }, options.headers || {});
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
  return api("api/session", { method: "POST", body: JSON.stringify({ name: name }) })
    .then(function () { S.sessionName = name; saveNameLocally(); });
}

/* ---------------- local mode storage (IndexedDB) ---------------- */
var DB = null;
function idb() {
  if (DB) return Promise.resolve(DB);
  return new Promise(function (resolve, reject) {
    if (!("indexedDB" in window)) return reject(new Error("No IndexedDB"));
    var r = indexedDB.open("ewishare", 2); // v2: adds the messages store
    r.onupgradeneeded = function () {
      var d = r.result;
      if (!d.objectStoreNames.contains("rooms")) d.createObjectStore("rooms", { keyPath: "id" });
      if (!d.objectStoreNames.contains("files")) {
        d.createObjectStore("files", { keyPath: "id" }).createIndex("roomId", "roomId");
      }
      if (!d.objectStoreNames.contains("messages")) {
        d.createObjectStore("messages", { keyPath: "id" }).createIndex("roomId", "roomId");
      }
    };
    r.onsuccess = function () { DB = r.result; resolve(DB); };
    r.onerror = function () { reject(r.error); };
  });
}
function tx(store, mode, fn) {
  return idb().then(function (d) {
    return new Promise(function (resolve, reject) {
      var t = d.transaction(store, mode);
      var req = fn(t.objectStore(store));
      t.oncomplete = function () { resolve(req && req.result); };
      t.onerror = function () { reject(t.error); };
    });
  });
}
function idbAll(store) { return tx(store, "readonly", function (s) { return s.getAll(); }); }
function idbPut(store, val) { return tx(store, "readwrite", function (s) { return s.put(val); }); }
function idbDel(store, key) { return tx(store, "readwrite", function (s) { return s.delete(key); }); }
function idbDelByRoom(store, roomId) {
  return idb().then(function (d) {
    return new Promise(function (resolve) {
      var t = d.transaction(store, "readwrite");
      var idx = t.objectStore(store).index("roomId");
      var req = idx.openCursor(IDBKeyRange.only(roomId));
      req.onsuccess = function () {
        var cur = req.result;
        if (cur) { cur.delete(); cur.continue(); }
      };
      t.oncomplete = function () { resolve(); };
      t.onerror = function () { resolve(); };
    });
  });
}
function fileFromRecord(f) {
  return {
    id: f.id, name: f.name, size: f.size, contentType: f.contentType,
    kind: f.kind, mine: true, enc: !!f.enc, createdAt: f.createdAt,
    url: f.blob ? URL.createObjectURL(f.blob) : null, _blob: f.blob || null
  };
}
function localLoad() {
  return idbAll("rooms").then(function (rooms) {
    return idbAll("files").then(function (files) {
      return idbAll("messages").then(function (messages) {
        S.localRooms = rooms.map(function (r) {
          return { room: r, members: [], memberCount: 0, files: [], messages: [] };
        });
        files.forEach(function (f) {
          var d = S.localRooms.filter(function (x) { return x.room.id === f.roomId; })[0];
          if (d) d.files.push(fileFromRecord(f));
        });
        messages.forEach(function (m) {
          var d = S.localRooms.filter(function (x) { return x.room.id === m.roomId; })[0];
          if (d) d.messages.push(m);
        });
        S.localRooms.sort(function (a, b) { return (b.room.createdAt || "") < (a.room.createdAt || "") ? -1 : 1; });
        S.localRooms.forEach(function (d) {
          d.files.sort(function (a, b) { return (b.createdAt || "") < (a.createdAt || "") ? -1 : 1; });
          d.messages.sort(function (a, b) { return (a.createdAt || "") < (b.createdAt || "") ? -1 : 1; });
        });
      });
    });
  }).catch(function () { /* no IDB (private mode?) — keep in-memory */ });
}
function localSummary(d) {
  return {
    id: d.room.id, code: d.room.code, name: d.room.name, kind: d.room.kind,
    hostName: d.room.hostName, isHost: true,
    downloadsEnabled: !!d.room.downloadsEnabled,
    e2ee: !!d.room.e2ee, hasPassword: !!d.room.password,
    fileCount: d.files.length, memberCount: 0
  };
}
function revokeRoom(d) {
  d.files.forEach(function (f) { if (f.url) URL.revokeObjectURL(f.url); });
}

/* ---------------- end-to-end encryption (WebCrypto) ---------------- */
function canCrypto() { return !!(window.crypto && crypto.subtle); }
function deriveKey(code, passphrase) {
  var te = new TextEncoder();
  return crypto.subtle.importKey("raw", te.encode(passphrase), "PBKDF2", false, ["deriveKey"])
    .then(function (base) {
      return crypto.subtle.deriveKey(
        { name: "PBKDF2", salt: te.encode("ewishare:v1:" + code), iterations: 420000, hash: "SHA-256" },
        base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    });
}
function encryptBlob(key, file) {
  var iv = crypto.getRandomValues(new Uint8Array(12));
  return file.arrayBuffer().then(function (buf) {
    return crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, buf);
  }).then(function (ct) {
    return new Blob([iv, new Uint8Array(ct)], { type: "application/octet-stream" });
  });
}
function decryptBuffer(key, buffer) {
  var iv = buffer.slice(0, 12);
  var ct = buffer.slice(12);
  return crypto.subtle.decrypt({ name: "AES-GCM", iv: iv }, key, ct);
}
function ensureRoomKey(room) {
  if (S.keys.has(room.id)) return Promise.resolve(S.keys.get(room.id));
  if (!canCrypto()) {
    toast("Encryption is unavailable on this connection (needs HTTPS or localhost).", "err");
    return Promise.resolve(null);
  }
  return askPassphrase(room.name).then(function (pass) {
    if (!pass) return null;
    return deriveKey(room.code, pass).then(function (k) {
      S.keys.set(room.id, k);
      return k;
    }).catch(function () {
      toast("Key derivation failed.", "err");
      return null;
    });
  });
}
function saveBlob(blob, name) {
  var u = URL.createObjectURL(blob);
  var a = document.createElement("a");
  a.href = u; a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(function () { URL.revokeObjectURL(u); }, 5000);
}

/* ---------------- rooms ---------------- */
function refreshRooms() {
  if (S.server) {
    if (!myName() && !S.sessionName) { S.rooms = []; renderRooms(); return Promise.resolve(); }
    return ensureSession()
      .then(function () { return api("api/rooms"); })
      .then(function (rooms) { S.rooms = rooms; renderRooms(); })
      .catch(function (e) { toast(e.message, "err"); });
  }
  S.rooms = S.localRooms.map(localSummary);
  renderRooms();
  return Promise.resolve();
}
function openRoom(id, goTo) {
  var done = function (detail) {
    S.detail = detail;
    try { localStorage.setItem("ewishare.lastRoom", detail.room.id); } catch (e) { /* private mode */ }
    renderAll();
    initChatForRoom();
    showPage(goTo ? goTo : (detail.room.kind === "film" ? "film" : "send"));
  };
  if (S.server) {
    return ensureSession()
      .then(function () { return api("api/rooms/" + encodeURIComponent(id)); })
      .then(done)
      .catch(function (e) {
        try { localStorage.removeItem("ewishare.lastRoom"); } catch (err) { /* ignore */ }
        toast(e.message, "err");
      });
  }
  var found = S.localRooms.filter(function (d) { return d.room.id === id; })[0];
  if (!found) { toast("That room is not on this device.", "err"); return Promise.resolve(); }
  done(found);
  return Promise.resolve();
}
function refreshDetail() {
  if (!S.detail) return Promise.resolve();
  if (!S.server) { renderAll(); return Promise.resolve(); }
  return api("api/rooms/" + encodeURIComponent(S.detail.room.id))
    .then(function (d) { S.detail = d; renderAll(); })
    .catch(function (e) { toast(e.message, "err"); });
}

/* create */
$("openCreateBtn").addEventListener("click", function () {
  $("roomName").value = "";
  $("roomPassword").value = "";
  $("roomPassphrase").value = "";
  $("roomE2ee").checked = false;
  $("e2eeHint").hidden = true;
  setKindUI("files");
  openOverlay("ovCreate");
});
function setKindUI(kind) {
  S.kind = kind;
  $("kindFilesBtn").classList.toggle("active", kind === "files");
  $("kindFilmBtn").classList.toggle("active", kind === "film");
  if (kind === "film" && $("roomE2ee").checked) {
    $("roomE2ee").checked = false;
    $("e2eeHint").hidden = false;
    $("e2eeHint").textContent = "Films cannot be end-to-end encrypted (streaming needs plain bytes) — encryption applies to file rooms only.";
  }
}
$("kindFilesBtn").addEventListener("click", function () { setKindUI("files"); });
$("kindFilmBtn").addEventListener("click", function () { setKindUI("film"); });
$("roomE2ee").addEventListener("change", function () {
  $("e2eeHint").hidden = !$("roomE2ee").checked;
  if ($("roomE2ee").checked && S.kind === "film") {
    $("roomE2ee").checked = false;
    $("e2eeHint").hidden = false;
    $("e2eeHint").textContent = "Films cannot be encrypted — choose a file room for E2EE.";
  }
});

$("createForm").addEventListener("submit", function (e) {
  e.preventDefault();
  var name = myName(), roomName = $("roomName").value.trim();
  var password = $("roomPassword").value;
  var e2ee = $("roomE2ee").checked;
  var passphrase = $("roomPassphrase").value;
  if (!name) return toast("Write your name first — the host list shows who joined.", "err");
  if (!roomName) return toast("Give the room a name.", "err");
  if (e2ee && S.kind === "film") return toast("Films cannot be end-to-end encrypted — use a file room.", "err");
  if (e2ee && !passphrase) return toast("Set a file passphrase for the encrypted room.", "err");
  if (e2ee && !canCrypto()) return toast("Encryption needs a secure origin (HTTPS or localhost). This page is not one.", "err");
  if (e2ee && passphrase.length < 8) return toast("Use at least 8 characters for the passphrase.", "err");

  if (S.server) {
    ensureSession()
      .then(function () {
        return api("api/rooms", { method: "POST", body: JSON.stringify({
          name: roomName, kind: S.kind, password: password, e2ee: e2ee }) });
      })
      .then(function (room) {
        if (e2ee) return deriveKey(room.code, passphrase).then(function (k) {
          S.keys.set(room.id, k);
          return room;
        });
        return room;
      })
      .then(function (room) {
        $("roomName").value = ""; $("roomPassword").value = ""; $("roomPassphrase").value = "";
        closeOverlay("ovCreate");
        toast("Room \u201c" + room.name + "\u201d created. Join code: " + room.code, "ok",
          { label: "Copy code", fn: function () { copyText(room.code); } });
        if (password) toast("Give people the code AND the password — you set both.", "info");
        return refreshRooms().then(function () { return openRoom(room.id); });
      })
      .catch(function (e) { toast(e.message, "err"); });
  } else {
    var room = {
      id: uid(), code: randCode(), name: roomName, kind: S.kind,
      hostName: name, downloadsEnabled: false,
      e2ee: e2ee, password: password || null, createdAt: new Date().toISOString()
    };
    var store = { id: room.id, code: room.code, name: room.name, kind: room.kind,
      hostName: room.hostName, downloadsEnabled: false,
      e2ee: e2ee, password: password || null, createdAt: room.createdAt };
    var after = function () {
      var detail = { room: room, members: [], memberCount: 0, files: [], messages: [] };
      S.localRooms.unshift(detail);
      $("roomName").value = ""; $("roomPassword").value = ""; $("roomPassphrase").value = "";
      closeOverlay("ovCreate");
      toast("Room \u201c" + room.name + "\u201d created on this device. Code: " + room.code, "ok",
        { label: "Copy code", fn: function () { copyText(room.code); } });
      toast("In local mode other devices cannot join — run server.js for that (see Help).", "info");
      refreshRooms().then(function () { openRoom(detail.room.id); });
    };
    if (e2ee) {
      deriveKey(room.code, passphrase).then(function (k) {
        S.keys.set(room.id, k);
        return idbPut("rooms", store);
      }).then(after).catch(function (err) { toast("Encryption failed: " + err.message, "err"); });
    } else {
      idbPut("rooms", store).then(after).catch(function () { after(); });
    }
  }
});

/* join */
$("openJoinBtn").addEventListener("click", function () {
  $("joinCode").value = "";
  $("joinPassword").value = "";
  $("joinPassphrase").value = "";
  openOverlay("ovJoin");
});
$("joinCode").addEventListener("input", function () {
  this.value = this.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
});
$("joinForm").addEventListener("submit", function (e) {
  e.preventDefault();
  var name = myName(), code = $("joinCode").value.trim().toUpperCase();
  var password = $("joinPassword").value, passphrase = $("joinPassphrase").value;
  if (!name) return toast("Write your name first — the host sees who joined.", "err");
  if (!code || code.length !== 6) return toast("Enter the 6-character room code.", "err");
  if (passphrase && !canCrypto()) return toast("This connection cannot use encryption (needs HTTPS or localhost).", "err");

  if (S.server) {
    ensureSession()
      .then(function () {
        return api("api/rooms/join", { method: "POST", body: JSON.stringify({
          code: code, password: password }) });
      })
      .then(function (room) {
        $("joinCode").value = ""; $("joinPassword").value = ""; $("joinPassphrase").value = "";
        closeOverlay("ovJoin");
        toast("You joined \u201c" + room.name + "\u201d.", "ok");
        var after = function () {
          return refreshRooms().then(function () { return openRoom(room.id); });
        };
        if (room.e2ee && passphrase) {
          return deriveKey(room.code, passphrase).then(function (k) {
            S.keys.set(room.id, k);
            return after();
          }).catch(function () {
            toast("Wrong passphrase — files stay locked until you enter the right one.", "err");
            return after();
          });
        }
        if (room.e2ee && !passphrase) {
          toast("This room is end-to-end encrypted. You can unlock files later when you open them.", "info");
        }
        return after();
      })
      .catch(function (e) { toast(e.message, "err"); });
  } else {
    var found = S.localRooms.filter(function (d) { return d.room.code === code; })[0];
    if (!found) {
      return toast("No room with that code on this device. In local mode (GitHub Pages) rooms live on one device only — the host must run server.js for other people to join.", "err");
    }
    if (found.room.password && found.room.password !== password) return toast("Wrong room password.", "err");
    $("joinCode").value = ""; $("joinPassword").value = ""; $("joinPassphrase").value = "";
    closeOverlay("ovJoin");
    toast("You are in \u201c" + found.room.name + "\u201d.", "ok");
    var after2 = function () { openRoom(found.room.id); };
    if (found.room.e2ee && passphrase) {
      deriveKey(found.room.code, passphrase).then(function (k) {
        S.keys.set(found.room.id, k);
        after2();
      }).catch(function () { toast("Wrong passphrase — files stay locked.", "err"); after2(); });
    } else after2();
  }
});

/* ---------------- uploads ---------------- */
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
  var room = S.detail.room;
  var payload = file;
  var storeType = file.type || "application/octet-stream";
  var enc = false;

  var prepare = Promise.resolve();
  if (room.e2ee && kind === "file") {
    if (!canCrypto()) return Promise.reject(new Error("Encryption needs HTTPS or localhost."));
    enc = true;
    prepare = ensureRoomKey(room).then(function (key) {
      if (!key) throw new Error("Passphrase is required to encrypt files here.");
      return encryptBlob(key, file);
    }).then(function (blob) { payload = blob; });
  } else if (room.e2ee && kind === "film") {
    return Promise.reject(new Error("Films are not encrypted in encrypted rooms — film hosting is off here."));
  }
  return prepare.then(function () {
    if (!S.server) {
      var rec = {
        id: uid(), roomId: room.id, name: file.name, size: file.size,
        contentType: enc ? "application/octet-stream" : storeType,
        kind: kind, enc: enc, createdAt: new Date().toISOString(),
        blob: payload
      };
      return idbPut("files", rec).then(function () {
        S.detail.files.unshift(fileFromRecord(rec));
        renderAll();
      });
    }
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      var url = "api/rooms/" + encodeURIComponent(room.id) +
        "/files?name=" + encodeURIComponent(file.name) + "&kind=" + kind;
      xhr.open("POST", url);
      xhr.setRequestHeader("Content-Type", enc ? "application/octet-stream" : storeType);
      xhr.upload.onprogress = function (e) {
        if (e.lengthComputable) {
          setProgress("Uploading " + file.name + " — " + fmtBytes(e.loaded) + " of " + fmtBytes(e.total), e.loaded / e.total);
        }
      };
      xhr.onload = function () {
        setProgress(null, null);
        var body = {};
        try { body = JSON.parse(xhr.responseText); } catch (err) { /* keep empty */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(body);
        else reject(new Error(body.error || ("Upload failed (" + xhr.status + ")")));
      };
      xhr.onerror = function () {
        setProgress(null, null);
        reject(new Error("Upload failed — connection problem. Nothing was saved."));
      };
      setProgress("Uploading " + file.name + (enc ? " (encrypted)" : "") + " (" + fmtBytes(payload.size) + ")\u2026", 0);
      xhr.send(payload);
    });
  });
}
function uploadFiles(fileList, kind) {
  var files = Array.prototype.slice.call(fileList);
  if (!files.length) return;
  if (!S.detail) return toast("Open a room first, then upload.", "err");
  var chain = Promise.resolve();
  files.forEach(function (file) {
    chain = chain.then(function () { return uploadOne(file, kind); })
      .then(function () {
        toast("Uploaded " + file.name + " (" + fmtBytes(file.size) + ")" + (S.detail && S.detail.room.e2ee && kind === "file" ? " — encrypted before it left this tab" : "") + ".", "ok");
      });
  });
  chain.then(function () { return refreshDetail(); })
    .then(function () { return refreshRooms(); })
    .catch(function (e) { toast(e.message, "err"); refreshDetail(); });
}
$("sendInput").addEventListener("change", function (e) {
  uploadFiles(e.target.files, "file"); e.target.value = "";
});
$("filmInput").addEventListener("change", function (e) {
  uploadFiles(e.target.files, "film"); e.target.value = "";
});

/* drag & drop */
["sendDrop", "filmDrop"].forEach(function (id) {
  var el = $(id);
  ["dragenter", "dragover"].forEach(function (ev) {
    el.addEventListener(ev, function (e) { e.preventDefault(); el.classList.add("dragging"); });
  });
  ["dragleave", "drop"].forEach(function (ev) {
    el.addEventListener(ev, function (e) {
      e.preventDefault();
      el.classList.remove("dragging");
      if (ev === "drop" && e.dataTransfer && e.dataTransfer.files.length) {
        uploadFiles(e.dataTransfer.files, id === "sendDrop" ? "file" : "film");
      }
    });
  });
});

/* ---------------- rendering ---------------- */
function routeFromHash() {
  var h = location.hash.replace(/^#\/?/, "");
  return PAGE_IDS.indexOf(h) >= 0 ? h : "rooms";
}
function applyPage(id) {
  PAGE_IDS.forEach(function (p) { $("page-" + p).hidden = p !== id; });
  document.querySelectorAll(".nav-btn").forEach(function (b) {
    var on = b.dataset.page === id;
    b.classList.toggle("active", on);
    if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  });
  document.title = "Ewishare — " + id.charAt(0).toUpperCase() + id.slice(1);
  if (id === "chat") { S.chat.unread = 0; renderChat(); }
}
function showPage(id) {
  applyPage(id);
  var want = "#" + id;
  if (location.hash !== want) history.replaceState(null, "", want);
}
window.addEventListener("hashchange", function () { applyPage(routeFromHash()); });
document.querySelectorAll(".nav-btn").forEach(function (b) {
  b.addEventListener("click", function () { location.hash = "#" + b.dataset.page; });
});

function copyText(text) {
  var fallback = function () {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (e) { /* ignore */ }
    document.body.removeChild(ta);
    return ok;
  };
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text).then(function () {
      toast("Copied to clipboard.", "ok");
    }).catch(function () {
      if (fallback()) toast("Copied to clipboard.", "ok");
      else toast("Copy failed — select the code and copy manually.", "err");
    });
  }
  if (fallback()) toast("Copied to clipboard.", "ok");
  else toast("Copy failed — select the code and copy manually.", "err");
  return Promise.resolve();
}

function typeIcon(f) {
  var t = f.contentType || "";
  if (t.indexOf("video/") === 0) return "play";
  if (t.indexOf("image/") === 0) return "image";
  if (t.indexOf("audio/") === 0) return "music";
  return "file";
}
function roomBadges(r) {
  var out = '<span class="badge">' + icon(r.kind === "film" ? "play" : "file") + (r.kind === "film" ? "film room" : "file room") + "</span>";
  if (r.hasPassword) out += '<span class="badge lock">' + icon("lock") + "password</span>";
  if (r.e2ee) out += '<span class="badge shield">' + icon("shield") + "e2ee</span>";
  return out;
}
function roomMenuHtml(r, isHost) {
  var items =
    '<button class="menu-item" data-act="open" data-id="' + r.id + '">' + icon("chev") + "Open</button>" +
    '<button class="menu-item" data-act="copyCode" data-id="' + r.id + '" data-code="' + esc(r.code) + '">' + icon("copy") + "Copy join code</button>";
  if (navigator.share) {
    items += '<button class="menu-item" data-act="shareInvite" data-id="' + r.id + '" data-code="' + esc(r.code) + '" data-name="' + esc(r.name) + '">' + icon("share") + "Share invite</button>";
  }
  items += '<div class="menu-sep"></div>' +
    (isHost
      ? '<button class="menu-item danger" data-act="deleteRoom" data-id="' + r.id + '">' + icon("trash") + "Delete room</button>"
      : '<button class="menu-item danger" data-act="leave" data-id="' + r.id + '">' + icon("leave") + "Leave room</button>");
  return '<div class="menu-wrap"><button class="icon-btn" data-menu type="button" aria-label="Room actions" aria-haspopup="true">' + icon("dots") + '</button><div class="menu" role="menu">' + items + "</div></div>";
}

function roomBarHtml() {
  if (!S.detail) {
    return '<div class="row-top"><div class="grow"><div class="row-title">' + bigIcon("info") + 'No room open</div>' +
      '<div class="meta">Create or join one first.</div></div>' +
      '<button class="ghost" data-act="goRooms">' + icon("chev") + 'Go to Rooms</button></div>';
  }
  var r = S.detail.room;
  var hostBlock = r.isHost
    ? '<label class="switch"><input type="checkbox" data-act="downloads"' + (r.downloadsEnabled ? " checked" : "") + '><span class="track"><span class="thumb"></span></span>Allow downloads</label>'
    : '<span class="meta">Downloads are <strong>' + (r.downloadsEnabled ? "ON" : "OFF") + "</strong> — set by the host.</span>";
  return '<div class="row-top"><div class="grow">' +
    '<div class="row-title"><strong>' + esc(r.name) + "</strong>" + roomBadges(r) + "</div>" +
    '<div class="meta">Join code <button class="roomCode code-copy" data-act="copyCode" data-id="' + r.id + '" data-code="' + esc(r.code) + '" type="button" title="Click to copy">' + esc(r.code) + "</button>" +
    ' · host ' + esc(r.hostName) + " · " + S.detail.memberCount + " joined</div></div>" +
    '<span class="actions"><button class="ghost" data-act="refresh">' + icon("refresh") + 'Refresh</button>' +
    roomMenuHtml(r, r.isHost) + "</span></div>" +
    '<div class="row-bottom">' + hostBlock + '<span class="meta">' +
    (r.downloadsEnabled ? "Everyone in the room can download."
      : "No download button for anyone. Films still play.") + "</span></div>";
}

function fileRowHtml(f) {
  var r = S.detail.room;
  var isVideo = !f.enc && (f.kind === "film" || (f.contentType || "").indexOf("video/") === 0);
  var canDownload = r.downloadsEnabled || r.isHost || f.mine;
  var canDelete = r.isHost || f.mine;
  var items = "";
  if (isVideo && f.url) items += '<button class="menu-item" data-act="watch" data-id="' + f.id + '">' + icon("play") + "Watch</button>";
  if (canDownload) items += '<button class="menu-item" data-act="download" data-id="' + f.id + '">' + icon(f.enc ? "key" : "download") + (f.enc ? "Save (decrypt)" : "Download") + "</button>";
  if (canDelete) items += '<button class="menu-item danger" data-act="deleteFile" data-id="' + f.id + '">' + icon("trash") + "Delete</button>";
  return "<li>" +
    '<span class="file-ic">' + icon(typeIcon(f)) + "</span>" +
    '<div class="grow"><div class="row-title"><strong>' + esc(f.name) + "</strong>" +
    (f.enc ? '<span class="badge shield">' + icon("shield") + "encrypted</span>" : "") + "</div>" +
    '<div class="meta">' + fmtBytes(f.size) + (f.createdAt ? " · " + fmtDate(f.createdAt) : "") +
    (f.mine ? " · uploaded by you" : "") + "</div></div>" +
    '<span class="actions">' +
    (isVideo && f.url ? '<button class="btn small" data-act="watch" data-id="' + f.id + '">' + icon("play") + "Watch</button>" : "") +
    (canDownload ? '<button class="ghost" data-act="download" data-id="' + f.id + '">' + icon(f.enc ? "key" : "download") + (f.enc ? "Save" : "Download") + "</button>" : "") +
    '<div class="menu-wrap"><button class="icon-btn" data-menu type="button" aria-label="File actions" aria-haspopup="true">' + icon("dots") + "</button>" +
    '<div class="menu" role="menu">' + (items || '<button class="menu-item" disabled>No actions</button>') + "</div></div>" +
    "</span></li>";
}

function renderRooms() {
  $("roomsEmpty").hidden = S.rooms.length > 0;
  $("roomsList").innerHTML = S.rooms.map(function (r) {
    return "<li>" +
      '<div class="grow"><div class="row-title"><strong>' + esc(r.name) + "</strong>" + roomBadges(r) + "</div>" +
      '<div class="meta">Code <button class="roomCode code-copy" data-act="copyCode" data-id="' + r.id + '" data-code="' + esc(r.code) + '" type="button" title="Click to copy">' + esc(r.code) + "</button>" +
      " · " + (r.isHost ? "you host" : "hosted by " + esc(r.hostName)) + " · " +
      r.fileCount + " file" + (r.fileCount === 1 ? "" : "s") + " · " +
      r.memberCount + " joined · downloads " + (r.downloadsEnabled ? "ON" : "OFF") + "</div></div>" +
      '<span class="actions"><button class="btn small" data-act="open" data-id="' + r.id + '">' + icon("chev") + "Open</button>" +
      roomMenuHtml(r, r.isHost) + "</span></li>";
  }).join("");
}

function renderFiles() {
  var files = S.detail ? S.detail.files.filter(function (f) { return f.kind === "file"; }) : [];
  $("sendEmpty").hidden = files.length > 0;
  $("sendEmpty").querySelector("p").textContent = S.detail ? "Nothing here yet." : "Open a room first.";
  $("sendList").innerHTML = files.map(fileRowHtml).join("");
}

function renderFilms() {
  var room = S.detail ? S.detail.room : null;
  $("filmNote").hidden = !(room && room.e2ee);
  $("filmDrop").hidden = !!(room && room.e2ee);
  var films = S.detail ? S.detail.files.filter(function (f) { return f.kind === "film"; }) : [];
  $("filmEmpty").hidden = films.length > 0;
  $("filmEmpty").querySelector("p").textContent = S.detail ? "No film hosted yet." : "Open a room first.";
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
    $("playingSize").textContent = fmtBytes(playing.size);
    $("playerWrap").hidden = false;
  } else {
    $("playerWrap").hidden = true;
    $("player").removeAttribute("src");
  }
}

function avatarClass(name) {
  var h = 0;
  for (var i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return "av" + (h % 8);
}
function memberRowHtml(m, buttons) {
  return '<li><span class="avatar ' + avatarClass(m.displayName || "?") + '">' + esc((m.displayName || "?").charAt(0).toUpperCase()) + "</span>" +
    '<div class="grow"><div class="row-title"><strong>' + esc(m.displayName) + "</strong>" +
    '<span class="status-chip ' + esc(m.status) + '">' + esc(m.status) + "</span></div>" +
    '<div class="meta">Joined ' + fmtDate(m.joinedAt) + "</div></div>" +
    '<span class="actions">' + buttons + "</span></li>";
}
function renderPeople() {
  var box = $("peopleContent");
  if (!S.detail) { box.innerHTML = ""; return; }
  var d = S.detail;
  if (!d.room.isHost) {
    box.innerHTML = '<div class="card"><p class="sub">You are in <strong>' + esc(d.room.name) +
      "</strong> with " + d.memberCount + " joined. Only the host (" + esc(d.room.hostName) +
      ") can see the list and manage people.</p></div>";
    return;
  }
  var active = d.members.filter(function (m) { return m.status === "active"; });
  var removed = d.members.filter(function (m) { return m.status === "removed"; });
  var blocked = d.members.filter(function (m) { return m.status === "blocked"; });
  var html = '<h2 class="section">In ' + esc(d.room.name) + " now (" + active.length + ")</h2>";
  if (!active.length) {
    html += '<p class="sub">Nobody has joined yet. Give them code <span class="roomCode">' + esc(d.room.code) + "</span>." +
      (S.server ? "" : " In local mode nobody else can join this device — run server.js for that.") + "</p>";
  } else {
    html += '<ul class="list">' + active.map(function (m) {
      return memberRowHtml(m,
        '<button class="ghost" data-act="member" data-status="removed" data-id="' + m.id + '">Remove</button>' +
        '<button class="ghost danger" data-act="member" data-status="blocked" data-id="' + m.id + '">Block</button>');
    }).join("") + "</ul>";
  }
  if (removed.length) {
    html += '<h2 class="section">Removed (' + removed.length + ")</h2>" +
      '<p class="sub">They are out, but the code still works for them. Block to stop that.</p>' +
      '<ul class="list">' + removed.map(function (m) {
        return memberRowHtml(m, '<button class="ghost danger" data-act="member" data-status="blocked" data-id="' + m.id + '">Block</button>');
      }).join("") + "</ul>";
  }
  html += '<h2 class="section">Block list (' + blocked.length + ")</h2>";
  if (!blocked.length) html += '<p class="sub">Nobody is blocked from this room.</p>';
  else {
    html += '<ul class="list">' + blocked.map(function (m) {
      return memberRowHtml(m, '<button class="btn small" data-act="member" data-status="unblocked" data-id="' + m.id + '">Unblock</button>');
    }).join("") + "</ul>";
  }
  box.innerHTML = html;
}

function renderAll() {
  var bar = roomBarHtml();
  $("sendRoomBar").innerHTML = bar;
  $("filmRoomBar").innerHTML = bar;
  $("chatRoomBar").innerHTML = bar;
  $("peopleRoomBar").innerHTML = bar;
  renderRooms(); renderFiles(); renderFilms(); renderPeople(); renderChat();
}

/* ---------------- chat ---------------- */
function chatSource() {
  if (!S.detail) return [];
  if (S.server) return S.chat.messages;
  return S.detail.messages || [];
}
function msgHtml(m) {
  var mine = !!(m.mine || (m.author === myName() && !S.server));
  var hostTag = m.host ? ' <span class="host-tag">host</span>' : "";
  return '<li class="msg' + (mine ? " own" : "") + '">' +
    (mine ? "" : '<span class="avatar ' + avatarClass(m.author || "?") + '">' +
      esc((m.author || "?").charAt(0).toUpperCase()) + "</span>") +
    '<div class="bubble"><div class="who">' + esc(m.author) + hostTag + "</div>" +
    '<div class="text">' + esc(m.text) + "</div>" +
    '<div class="when">' + esc(fmtTime(m.createdAt)) + "</div></div></li>";
}
function renderChat() {
  var listEl = $("chatList");
  if (!listEl) return;
  var list = chatSource();
  var open = !!S.detail;
  $("chatEmpty").hidden = open && list.length > 0;
  $("chatEmpty").querySelector("p").textContent = open
    ? "No messages yet — say something."
    : "Open a room first, then chat here.";
  listEl.innerHTML = list.map(msgHtml).join("");
  var count = list.length;
  $("chatCount").textContent = open && count
    ? count + " message" + (count === 1 ? "" : "s") + " in this room"
    : "";
  $("chatClearBtn").hidden = !(open && S.detail.room.isHost);
  $("chatInput").disabled = !open;
  $("chatSendBtn").disabled = !open;
  var badge = $("chatBadge");
  if (badge) {
    badge.hidden = !(S.chat.unread > 0);
    badge.textContent = S.chat.unread > 99 ? "99+" : String(S.chat.unread);
  }
}
function scrollChat(force) {
  var el = $("chatScroll");
  if (!el) return;
  var nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  if (force || nearBottom) el.scrollTop = el.scrollHeight;
}
function mergeChat(list) {
  if (!list || !list.length || !S.server) return;
  list.forEach(function (m) {
    if (m.seq > S.chat.lastSeq) S.chat.lastSeq = m.seq;
    if (!S.chat.messages.some(function (x) { return x.id === m.id; })) S.chat.messages.push(m);
  });
  S.chat.messages.sort(function (a, b) { return a.seq - b.seq; });
  if (S.chat.messages.length > 300) S.chat.messages = S.chat.messages.slice(-300);
}
function loadChat(reset) {
  if (!S.server || !S.detail) return Promise.resolve();
  if (reset) { S.chat.messages = []; S.chat.lastSeq = 0; }
  return api("api/rooms/" + encodeURIComponent(S.detail.room.id) +
      "/messages?after=" + S.chat.lastSeq)
    .then(function (body) {
      var fromOthers = 0;
      (body.messages || []).forEach(function (m) { if (!m.mine) fromOthers++; });
      mergeChat(body.messages || []);
      if (fromOthers && $("page-chat").hidden) S.chat.unread += fromOthers;
      renderChat();
      scrollChat(fromOthers > 0 && !$("page-chat").hidden);
      return body;
    })
    .catch(function (err) {
      if (reset) toast(err.message, "err");
      stopChatLoop(); // room gone or lost access — stop polling silently
    });
}
function startChatLoop() {
  stopChatLoop();
  if (!S.server) return;
  S.chat.timer = setInterval(function () {
    if (!S.detail || !S.chat.timer) return;
    // when the tab is hidden, poll at most every ~12 s instead of every 3 s
    if (document.hidden && Date.now() - S.chat.lastPoll < 12000) return;
    S.chat.lastPoll = Date.now();
    loadChat(false);
  }, 3000);
}
function stopChatLoop() {
  if (S.chat.timer) { clearInterval(S.chat.timer); S.chat.timer = null; }
}
function initChatForRoom() {
  S.chat.unread = 0;
  if (S.server) {
    S.chat.messages = [];
    S.chat.lastSeq = 0;
    loadChat(true).then(function () { scrollChat(true); });
    startChatLoop();
  } else {
    renderChat();
    scrollChat(true);
  }
}

$("chatForm").addEventListener("submit", function (e) {
  e.preventDefault();
  var input = $("chatInput");
  var text = input.value.trim();
  if (!text) return;
  if (!S.detail) return toast("Open a room first, then chat here.", "err");
  if (!S.server && !myName()) return toast("Write your name first (top of the Rooms page).", "err");
  input.value = "";
  if (S.server) {
    ensureSession()
      .then(function () {
        return api("api/rooms/" + encodeURIComponent(S.detail.room.id) + "/messages", {
          method: "POST", body: JSON.stringify({ text: text })
        });
      })
      .then(function (m) {
        mergeChat([m]);
        renderChat();
        scrollChat(true);
      })
      .catch(function (err) {
        input.value = text; // give the text back so nothing is lost
        toast(err.message, "err");
      });
  } else {
    var rec = {
      id: uid(), roomId: S.detail.room.id, author: myName(),
      text: text, mine: true, host: true, createdAt: new Date().toISOString()
    };
    S.detail.messages.push(rec);
    renderChat();
    scrollChat(true);
    idbPut("messages", rec).catch(function () { /* memory only */ });
  }
  input.focus();
});

$("chatClearBtn").addEventListener("click", function () {
  if (!S.detail || !S.detail.room.isHost) return;
  confirmBox({
    title: "Clear the chat?",
    body: "All messages in this room are removed for everyone. This cannot be undone.",
    ok: "Clear chat", danger: true
  }).then(function (yes) {
    if (!yes) return;
    if (S.server) {
      api("api/rooms/" + encodeURIComponent(S.detail.room.id) + "/messages/clear", {
        method: "POST", body: "{}"
      }).then(function () {
        S.chat.messages = [];
        S.chat.lastSeq = 0;
        S.chat.unread = 0;
        renderChat();
        toast("Chat cleared for everyone in the room.", "ok");
        startChatLoop();
      }).catch(function (err) { toast(err.message, "err"); });
    } else {
      S.detail.messages = [];
      S.chat.unread = 0;
      idbDelByRoom("messages", S.detail.room.id).then(function () {
        renderChat();
        toast("Chat cleared.", "ok");
      });
    }
  });
});

/* ---------------- actions (event delegation) ---------------- */
async function downloadFile(f) {
  var room = S.detail.room;
  if (!S.server) {
    if (f.enc) {
      var key = await ensureRoomKey(room);
      if (!key) return;
      try {
        var buf = await f._blob.arrayBuffer();
        var pt = await decryptBuffer(key, buf);
        saveBlob(new Blob([pt]), f.name);
        toast("Decrypted and saved " + f.name + ".", "ok");
      } catch (e) {
        toast("Could not decrypt — wrong passphrase or damaged file.", "err");
      }
    } else if (f.url) {
      var a = document.createElement("a");
      a.href = f.url; a.download = f.name;
      document.body.appendChild(a); a.click(); a.remove();
    }
    return;
  }
  var url = f.url + (room.downloadsEnabled ? "?download=1" : "");
  try {
    var res = await fetch(url);
    if (!res.ok) {
      var body = {};
      try { body = await res.json(); } catch (e) { /* ignore */ }
      toast(body.error || ("Download failed (" + res.status + ")."), "err");
      return;
    }
    if (room.e2ee) {
      var k = await ensureRoomKey(room);
      if (!k) return;
      var ct = await res.arrayBuffer();
      try {
        var pt2 = await decryptBuffer(k, ct);
        saveBlob(new Blob([pt2]), f.name);
        toast("Decrypted and saved " + f.name + ".", "ok");
      } catch (e) {
        toast("Could not decrypt — wrong passphrase or damaged file.", "err");
      }
    } else {
      saveBlob(await res.blob(), f.name);
      toast("Downloading " + f.name + ".", "ok");
    }
  } catch (e) {
    toast("Download failed — connection problem.", "err");
  }
}

document.addEventListener("click", function (e) {
  var btn = e.target.closest ? e.target.closest("[data-act]") : null;
  if (!btn || btn.dataset.act === "downloads") return;
  var act = btn.dataset.act, id = btn.dataset.id;
  if (act === "goRooms") showPage("rooms");
  else if (act === "refresh") refreshDetail().then(refreshRooms);
  else if (act === "open") openRoom(id);
  else if (act === "copyCode") copyText(btn.dataset.code || "");
  else if (act === "shareInvite") {
    if (navigator.share) {
      navigator.share({
        title: "Ewishare room invite",
        text: "Join my Ewishare room \u201c" + (btn.dataset.name || "") + "\u201d — code: " + (btn.dataset.code || "")
      }).catch(function () { /* user cancelled */ });
    }
  }
  else if (act === "watch") { S.playingId = id; renderFilms(); var p = $("player"); if (p.play) p.play().catch(function () {}); }
  else if (act === "download") {
    var f = S.detail ? S.detail.files.filter(function (x) { return x.id === id; })[0] : null;
    if (f) downloadFile(f);
  }
  else if (act === "deleteFile") {
    var file = S.detail.files.filter(function (x) { return x.id === id; })[0];
    confirmBox({
      title: "Delete file?",
      body: "\u201c" + (file ? file.name : "file") + "\u201d is removed from the room immediately, for everyone.",
      ok: "Delete", danger: true
    }).then(function (yes) {
      if (!yes) return;
      var done = function () {
        toast("Deleted " + (file ? file.name : "file") + ". It is gone from the room.", "ok");
        return refreshDetail().then(refreshRooms);
      };
      if (S.server) {
        api("api/files/" + encodeURIComponent(id), { method: "DELETE" })
          .then(done).catch(function (err) { toast(err.message, "err"); });
      } else {
        if (file && file.url) URL.revokeObjectURL(file.url);
        S.detail.files = S.detail.files.filter(function (x) { return x.id !== id; });
        idbDel("files", id).then(done).catch(done);
      }
    });
  }
  else if (act === "deleteRoom") {
    confirmBox({
      title: "Delete this room?",
      html: "The room, its files, its chat and its member list are deleted for <strong>everyone</strong>. This cannot be undone.",
      ok: "Delete room", danger: true
    }).then(function (yes) {
      if (!yes) return;
      var finish = function () {
        if (S.detail && S.detail.room.id === id) S.detail = null;
        S.keys.delete(id);
        stopChatLoop();
        S.chat.messages = [];
        S.chat.unread = 0;
        try { localStorage.removeItem("ewishare.lastRoom"); } catch (err) { /* ignore */ }
        toast("Room and its files are deleted.", "ok");
        refreshRooms(); renderAll(); showPage("rooms");
      };
      if (S.server) {
        api("api/rooms/" + encodeURIComponent(id), { method: "DELETE" })
          .then(finish).catch(function (err) { toast(err.message, "err"); });
      } else {
        var d = S.localRooms.filter(function (x) { return x.room.id === id; })[0];
        if (d) revokeRoom(d);
        S.localRooms = S.localRooms.filter(function (x) { return x.room.id !== id; });
        Promise.all([idbDel("rooms", id), idbDelByRoom("files", id), idbDelByRoom("messages", id)])
          .then(finish).catch(finish);
      }
    });
  }
  else if (act === "leave") {
    confirmBox({ title: "Leave this room?", body: "You leave the room and it disappears from your list. You can rejoin with the code.", ok: "Leave" })
      .then(function (yes) {
        if (!yes) return;
        api("api/rooms/" + encodeURIComponent(id) + "/leave", { method: "POST", body: "{}" })
          .then(function () {
            if (S.detail && S.detail.room.id === id) S.detail = null;
            stopChatLoop();
            S.chat.messages = [];
            try { localStorage.removeItem("ewishare.lastRoom"); } catch (err) { /* ignore */ }
            toast("You left the room.", "ok");
            return refreshRooms();
          })
          .then(renderAll)
          .catch(function (err) { toast(err.message, "err"); });
      });
  }
  else if (act === "member") {
    var status = btn.dataset.status;
    var proceed = Promise.resolve(true);
    if (status === "blocked") {
      proceed = confirmBox({
        title: "Block this person?",
        body: "The join code stops working for them until you unblock. They cannot rejoin.",
        ok: "Block", danger: true
      });
    }
    proceed.then(function (yes) {
      if (!yes) return;
      api("api/rooms/" + encodeURIComponent(S.detail.room.id) + "/members/" + encodeURIComponent(id),
        { method: "POST", body: JSON.stringify({ status: status }) })
        .then(function () {
          toast(status === "blocked" ? "Blocked. The code no longer works for them."
            : status === "removed" ? "Removed from the room."
            : "Unblocked. They can join with the code again.", "ok");
          return refreshDetail().then(refreshRooms);
        })
        .catch(function (err) { toast(err.message, "err"); });
    });
  }
});

document.addEventListener("change", function (e) {
  var box = e.target.closest ? e.target.closest("[data-act=downloads]") : null;
  if (!box || !S.detail) return;
  var enabled = box.checked;
  var done = function () {
    S.detail.room.downloadsEnabled = enabled;
    toast(enabled
      ? "Downloads are ON. Everyone in the room now sees a download button."
      : "Downloads are OFF. No download button for anyone; films can still be watched.", "ok");
    renderAll(); refreshRooms();
  };
  if (S.server) {
    api("api/rooms/" + encodeURIComponent(S.detail.room.id) + "/downloads",
      { method: "POST", body: JSON.stringify({ enabled: enabled }) })
      .then(done)
      .catch(function (err) { toast(err.message, "err"); renderAll(); });
  } else done();
});

/* ---------------- identity ---------------- */
$("saveNameBtn").addEventListener("click", function () {
  var name = myName();
  if (!name) return toast("Write your name first.", "err");
  saveNameLocally();
  if (S.server && S.sessionName !== name) {
    api("api/session", { method: "POST", body: JSON.stringify({ name: name }) })
      .then(function () { S.sessionName = name; toast("Name saved — rooms will show it.", "ok"); })
      .catch(function (e) { toast(e.message, "err"); });
  } else {
    toast("Name saved on this device.", "ok");
  }
});

/* ---------------- PWA ---------------- */
function registerSW() {
  if (!("serviceWorker" in navigator)) return;
  var secure = location.protocol === "https:" ||
    ["localhost", "127.0.0.1"].indexOf(location.hostname) >= 0;
  if (!secure) return;
  navigator.serviceWorker.register("sw.js").catch(function (err) {
    console.warn("Service worker registration failed:", err);
  });
}
window.addEventListener("beforeinstallprompt", function (e) {
  e.preventDefault();
  S.deferredInstall = e;
  $("installBtn").hidden = false;
});
window.addEventListener("appinstalled", function () {
  $("installBtn").hidden = true;
  toast("Ewishare installed — it now runs like a native app.", "ok");
});
$("installBtn").addEventListener("click", function () {
  if (!S.deferredInstall) return;
  S.deferredInstall.prompt();
  S.deferredInstall.userChoice.then(function () { S.deferredInstall = null; });
});
function setOffline(on) { $("offlineBanner").hidden = !on; }
window.addEventListener("offline", function () { setOffline(true); });
window.addEventListener("online", function () { setOffline(false); });

/* ---------------- start: detect mode ---------------- */
function restoreLastRoom() {
  var last = null;
  try { last = localStorage.getItem("ewishare.lastRoom"); } catch (e) { /* ignore */ }
  if (!last) return Promise.resolve();
  var known = S.server
    ? S.rooms.some(function (r) { return r.id === last; })
    : S.localRooms.some(function (d) { return d.room.id === last; });
  if (!known) {
    try { localStorage.removeItem("ewishare.lastRoom"); } catch (e) { /* ignore */ }
    return Promise.resolve();
  }
  // reopen in the background; keep the page the visitor is on
  return openRoom(last, routeFromHash());
}
function setModeChip(server) {
  var chip = $("modeChip");
  chip.className = "mode-chip " + (server ? "server" : "local");
  chip.innerHTML = icon(server ? "server" : "globe") + "<span>" +
    (server ? "Server mode — rooms are shared" : "Local mode — this device only") + "</span>";
  $("footMode").textContent = server ? "server mode" : "local mode";
  $("helpMode").innerHTML = server
    ? "<strong>Server mode.</strong> Rooms are real and shared — give people the code and they join from any phone, computer or country. Chat, files and films sync between everyone."
    : "<strong>Local mode</strong> (static hosting such as GitHub Pages). Rooms, chat, files and films work on this device only, saved in your browser. For other people to join, run <span class='mono'>node server.js</span> or deploy this repo to a Node host — see Help.";
}
function detectMode() {
  var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 3000) : null;
  var opts = ctrl ? { signal: ctrl.signal } : {};
  return fetch("api/health", opts).then(function (res) {
    return res.ok ? res.json().catch(function () { return null; }) : null;
  }).then(function (body) {
    return !!(body && body.ok);
  }).catch(function () {
    return false;
  }).finally(function () { if (timer) clearTimeout(timer); });
}

loadNameLocally();
applyPage(routeFromHash());
renderAll();
registerSW();
setOffline(!navigator.onLine);

detectMode().then(function (server) {
  S.server = server;
  setModeChip(server);
  if (server) {
    return api("api/me").then(function (me) {
      if (me && me.name) { $("nameInput").value = me.name; S.sessionName = me.name; saveNameLocally(); }
    }).catch(function () { /* not signed in yet */ })
      .then(refreshRooms)
      .then(renderAll)
      .then(restoreLastRoom);
  }
  return localLoad().then(function () {
    return refreshRooms();
  }).then(renderAll).then(restoreLastRoom);
});
