"use strict";
/* eWiShare — pure helpers. No DOM here, so Node tests can import it too. */

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
function fmtBytes(bytes) {
  var n = Number(bytes) || 0;
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
  if (n < 1073741824) return (n / 1048576).toFixed(2) + " MB";
  return (n / 1073741824).toFixed(2) + " GB";
}
function fmtSpeed(bps) {
  if (!bps || bps < 1) return "—";
  return fmtBytes(bps) + "/s";
}
var CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function makeCode(rng) {
  /* 6 chars from a 31-symbol alphabet: ~31^6 ≈ 887 million codes. */
  var out = "", bytes = new Uint8Array(6);
  (rng || crypto.getRandomValues).call(crypto, bytes);
  for (var i = 0; i < 6; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}
function normalizeCode(code) {
  return String(code || "").trim().toUpperCase().replace(/[\s-]/g, "");
}
function uid() {
  return crypto.randomUUID
    ? crypto.randomUUID()
    : "id-" + Date.now() + "-" + Math.random().toString(16).slice(2);
}
function timeAgo(iso) {
  var s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 86400) return Math.round(s / 3600) + " h ago";
  return new Date(iso).toLocaleDateString();
}
function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
function throttle(fn, ms) {
  var last = 0, timer = null;
  return function () {
    var args = arguments, that = this, now = Date.now();
    if (now - last >= ms) { last = now; fn.apply(that, args); }
    else if (!timer) {
      timer = setTimeout(function () { timer = null; last = Date.now(); fn.apply(that, args); }, ms - (now - last));
    }
  };
}

/* CommonJS export for the Node test-suite; harmless in the browser. */
if (typeof module !== "undefined" && module.exports) {
  module.exports = { esc: esc, fmtBytes: fmtBytes, fmtSpeed: fmtSpeed, makeCode: makeCode,
    normalizeCode: normalizeCode, uid: uid, timeAgo: timeAgo, clamp: clamp, throttle: throttle };
}
