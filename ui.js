"use strict";
/* eWiShare UI kit — toasts, modals, dropdowns.
   Toast rules (by design):
   1. ONE toast at a time: a new toast replaces the old one instantly —
      it never stacks below or above the previous toast.
   2. Every toast has an X button to remove it.
   3. Swipe away with a finger (or mouse drag) — left/right/down dismisses it.
   4. Pause the auto-close while the pointer is on the toast. */

var Toast = (function () {
  var root = document.getElementById("toasts");
  var current = null;        /* the single live toast element */
  var hideTimer = null;
  var TTL = 4200;

  function icon(type) {
    var id = type === "ok" ? "#i-check" : type === "error" ? "#i-alert"
      : type === "warn" ? "#i-alert" : "#i-info";
    return '<svg class="t-ic"><use href="' + id + '"/></svg>';
  }

  function kill(fast) {
    if (!current) return;
    var el = current, swipe = el._swipe || "";
    current = null;
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    el.classList.add("out");
    if (swipe) el.style.transform = swipe;
    setTimeout(function () { el.remove(); }, fast ? 120 : 220);
  }

  function show(msg, opts) {
    opts = opts || {};
    kill(true); /* rule 1: replace, never stack */
    var el = document.createElement("div");
    el.className = "toast " + (opts.type || "info");
    el.setAttribute("role", "status");
    el.innerHTML =
      icon(opts.type || "info") +
      '<div class="t-body">' + msg + "</div>" +
      '<button class="t-x" aria-label="Dismiss"><svg><use href="#i-x"/></svg></button>';
    root.appendChild(el);
    current = el;

    el.querySelector(".t-x").addEventListener("click", function () { kill(false); });

    /* pause while hovered / focused (silky detail) */
    var remain = TTL, paused = false, started = Date.now();
    function tick() {
      if (!current || current !== el) return;
      if (paused) { started = Date.now(); hideTimer = setTimeout(tick, 400); return; }
      remain -= Date.now() - started;
      if (remain <= 0) { kill(false); return; }
      started = Date.now();
      hideTimer = setTimeout(tick, Math.min(remain, 600));
    }
    hideTimer = setTimeout(tick, 600);
    el.addEventListener("pointerenter", function () { paused = true; });
    el.addEventListener("pointerleave", function () { paused = false; });

    /* swipe-to-dismiss (pointer events: works for finger and mouse) */
    var sx = 0, sy = 0, dragging = false;
    el.addEventListener("pointerdown", function (e) {
      if (e.target.closest(".t-x")) return;
      dragging = true; sx = e.clientX; sy = e.clientY;
      el.style.transition = "none";
      try { el.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    });
    el.addEventListener("pointermove", function (e) {
      if (!dragging) return;
      var dx = e.clientX - sx, dy = e.clientY - sy;
      el.style.transform = "translate(" + dx + "px," + dy + "px) scale(" +
        Math.max(.82, 1 - Math.abs(dx) / 500) + ")";
    });
    function endDrag(e) {
      if (!dragging) return;
      dragging = false;
      var dx = e.clientX - sx, dy = e.clientY - sy;
      if (Math.abs(dx) > 64 && Math.abs(dx) > Math.abs(dy)) {
        el._swipe = "translate(" + (dx > 0 ? 480 : -480) + "px,0)";
        kill(false);
      } else if (dy > 56) {
        el._swipe = "translate(0,140px)";
        kill(false);
      } else {
        el.style.transition = "";
        el.style.transform = "";
      }
    }
    el.addEventListener("pointerup", endDrag);
    el.addEventListener("pointercancel", endDrag);
    return el;
  }

  return {
    show: show,
    ok: function (m, o) { return show(m, Object.assign({ type: "ok" }, o)); },
    error: function (m, o) { return show(m, Object.assign({ type: "error" }, o)); },
    warn: function (m, o) { return show(m, Object.assign({ type: "warn" }, o)); },
    info: function (m, o) { return show(m, Object.assign({ type: "info" }, o)); },
    dismiss: function () { kill(false); }
  };
})();

/* ---------------- Modal ---------------- */
var Modal = (function () {
  var openEl = null;

  function close() {
    if (!openEl) return;
    var back = openEl;
    openEl = null;
    back.remove();
    document.body.style.overflow = "";
  }

  /* Modal.open({title, icon, body(html), actions:[{label, class, onClick}]}) */
  function open(opts) {
    close();
    var back = document.createElement("div");
    back.className = "modal-back";
    back.innerHTML =
      '<div class="modal" role="dialog" aria-modal="true">' +
      '<div class="modal-head">' +
      (opts.icon ? '<svg class="m-ic"><use href="' + opts.icon + '"/></svg>' : "") +
      '<span class="modal-title">' + opts.title + "</span>" +
      '<button class="icon-btn modal-x" aria-label="Close"><svg><use href="#i-x"/></svg></button>' +
      "</div>" +
      '<div class="modal-body">' + (opts.body || "") + "</div>" +
      '<div class="modal-foot">' +
      (opts.actions || [{ label: "OK", class: "btn" }]).map(function (a, i) {
        return '<button class="' + (a.class || "ghost") + '" data-mi="' + i + '">' + a.label + "</button>";
      }).join("") +
      "</div></div>";
    document.body.appendChild(back);
    document.body.style.overflow = "hidden";
    openEl = back;

    back.querySelector(".modal-x").addEventListener("click", close);
    back.addEventListener("pointerdown", function (e) {
      if (e.target === back) close();
    });
    var acts = opts.actions || [{ label: "OK", class: "btn" }];
    back.querySelectorAll("[data-mi]").forEach(function (b) {
      b.addEventListener("click", function () {
        var act = acts[Number(b.dataset.mi)];
        if (!act || act.onClick === false) return; /* false = stay open */
        var keep = act.onClick && act.onClick(back) === false;
        if (!keep) close();
      });
    });
    var first = back.querySelector("input, button.btn");
    if (first) setTimeout(function () { first.focus(); }, 60);
    return back;
  }

  /* confirm({title, text, okLabel, danger}) -> Promise<bool> */
  function confirm(opts) {
    return new Promise(function (resolve) {
      open({
        title: opts.title || "Are you sure?",
        icon: opts.icon || (opts.danger ? "#i-alert" : "#i-help"),
        body: '<p class="sub" style="margin:0">' + (opts.text || "") + "</p>",
        actions: [
          { label: opts.cancelLabel || "Cancel", class: "ghost", onClick: function () { resolve(false); } },
          { label: opts.okLabel || "Confirm", class: opts.danger ? "ghost danger" : "btn",
            onClick: function () { resolve(true); } }
        ]
      });
    });
  }

  return {
    open: open,
    confirm: confirm,
    close: close
  };
})();

document.addEventListener("keydown", function (e) {
  if (e.key === "Escape") { Modal.close(); Dropdown.closeAll(); }
});

/* ---------------- Dropdown ---------------- */
var Dropdown = (function () {
  var openMenu = null;

  function closeAll() {
    if (!openMenu) return;
    openMenu.menu.remove();
    openMenu.btn.setAttribute("aria-expanded", "false");
    openMenu = null;
    document.removeEventListener("pointerdown", outside, true);
  }
  function outside(e) {
    if (openMenu && !openMenu.menu.contains(e.target)) closeAll();
  }

  /* Dropdown.attach(btn, [{label, icon, danger, sep, onClick}]) */
  function attach(btn, items) {
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (openMenu && openMenu.btn === btn) { closeAll(); return; }
      closeAll();
      var menu = document.createElement("div");
      menu.className = "dd";
      menu.setAttribute("role", "menu");
      menu.innerHTML = items.map(function (it, i) {
        if (it.sep) return '<div class="dd-sep"></div>';
        return '<button class="dd-item' + (it.danger ? " danger" : "") + '" role="menuitem" data-di="' + i + '">' +
          (it.icon ? '<svg><use href="' + it.icon + '"/></svg>' : "") +
          "<span>" + it.label + "</span></button>";
      }).join("");
      var r = btn.getBoundingClientRect();
      menu.style.top = r.bottom + 8 + window.scrollY + "px";
      var wantRight = window.innerWidth - r.right;
      menu.style.left = "auto";
      menu.style.right = Math.max(8, Math.min(wantRight, window.innerWidth - 216)) + "px";
      document.body.appendChild(menu);
      /* keep fully on screen */
      var mr = menu.getBoundingClientRect();
      if (mr.right > window.innerWidth - 8) { menu.style.right = "8px"; }
      if (mr.bottom > window.innerHeight - 8) {
        menu.style.top = "auto";
        menu.style.bottom = window.innerHeight - r.top + 8 + "px";
      }
      openMenu = { btn: btn, menu: menu };
      btn.setAttribute("aria-expanded", "true");
      document.addEventListener("pointerdown", outside, true);

      menu.querySelectorAll("[data-di]").forEach(function (b) {
        b.addEventListener("click", function () {
          var it = items[Number(b.dataset.di)];
          closeAll();
          if (it.onClick) it.onClick();
        });
      });
      menu.addEventListener("keydown", function (e) {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        e.preventDefault();
        var btns = Array.prototype.slice.call(menu.querySelectorAll(".dd-item"));
        var i = btns.indexOf(document.activeElement);
        var next = e.key === "ArrowDown" ? Math.min(btns.length - 1, i + 1) : Math.max(0, i - 1);
        btns[next < 0 ? 0 : next].focus();
      });
      var f = menu.querySelector(".dd-item");
      if (f) f.focus();
    });
  }

  return { attach: attach, closeAll: closeAll };
})();

/* ---------------- small utilities ---------------- */
function iconUse(id, size) {
  return '<svg style="width:' + (size || 18) + "px;height:" + (size || 18) + 'px"><use href="' + id + '"/></svg>';
}
