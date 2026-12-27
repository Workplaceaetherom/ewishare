/* ============================================================
   CipherVault — ui.js
   UI toolkit: modals (focus-trapped, Esc-aware), dropdown menu,
   toasts, tabs, icon helper, HTML escaping.
   ============================================================ */

(function (root) {
  'use strict';

  const $ = (sel, ctx) => (ctx || document).querySelector(sel);
  const $$ = (sel, ctx) => Array.from((ctx || document).querySelectorAll(sel));

  const U = {};

  /* ---------- escaping (XSS defence for vault data in the DOM) ---------- */

  function escapeHTML(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /* ---------- icons ---------- */

  function icon(name, cls) {
    return '<svg class="icon' + (cls ? ' ' + cls : '') + '" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
  }

  /* ---------- modal stack ---------- */

  const modalStack = [];
  let lastFocus = null;

  const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="range"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  function openModal(id) {
    const back = document.getElementById(id);
    if (!back || back.classList.contains('open')) return null;
    back.classList.add('open');
    modalStack.push(back);
    lastFocus = document.activeElement;
    const first = back.querySelector('[data-autofocus]') || back.querySelector(FOCUSABLE);
    if (first) first.focus();
    return back;
  }

  function closeModal(id) {
    const back = typeof id === 'string' ? document.getElementById(id) : id;
    if (!back || !back.classList.contains('open')) return false;
    back.classList.remove('open');
    const i = modalStack.lastIndexOf(back);
    if (i >= 0) modalStack.splice(i, 1);
    if (modalStack.length === 0 && lastFocus && lastFocus.focus) lastFocus.focus();
    return true;
  }

  function topModal() {
    return modalStack[modalStack.length - 1] || null;
  }

  /* one global key handler: Esc + focus trap for the topmost modal */
  document.addEventListener('keydown', (e) => {
    const top = topModal();
    if (!top) return;
    if (e.key === 'Escape') {
      if (top.dataset && top.classList.contains('is-static')) return; // unlock dialog stays
      const id = top.id;
      closeModal(top);
      top.dispatchEvent(new CustomEvent('modal:dismissed', { bubbles: true }));
      if (id === 'modal-confirm') root.dispatchEvent(new CustomEvent('confirm:dismissed'));
      e.preventDefault();
    } else if (e.key === 'Tab') {
      const box = top.querySelector('.modal');
      if (!box) return;
      const items = $$('input:not([disabled]), button:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href]', box)
        .filter((el) => el.offsetParent !== null);
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { last.focus(); e.preventDefault(); }
      else if (!e.shiftKey && document.activeElement === last) { first.focus(); e.preventDefault(); }
    }
  });

  /* backdrop click closes non-static modals */
  document.addEventListener('click', (e) => {
    const back = e.target;
    if (back && back.classList && back.classList.contains('modal-backdrop') && !back.classList.contains('is-static')) {
      closeModal(back);
      back.dispatchEvent(new CustomEvent('modal:dismissed', { bubbles: true }));
      if (back.id === 'modal-confirm') root.dispatchEvent(new CustomEvent('confirm:dismissed'));
    }
  });

  /* [data-close] buttons and [data-eye] toggles */
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-close]');
    if (btn) {
      const back = btn.closest('.modal-backdrop');
      if (back) {
        closeModal(back);
        back.dispatchEvent(new CustomEvent('modal:dismissed', { bubbles: true }));
      }
      return;
    }
    const eye = e.target.closest('[data-eye]');
    if (eye) {
      const input = document.getElementById(eye.dataset.eye);
      if (input) {
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        eye.title = show ? 'Hide' : 'Show';
        const use = eye.querySelector('use');
        if (use) use.setAttribute('href', show ? '#i-eye-off' : '#i-eye');
      }
    }
  });

  /* ---------- confirm dialog (Promise-based) ---------- */

  function confirm(opts) {
    opts = opts || {};
    return new Promise((resolve) => {
      const back = document.getElementById('modal-confirm');
      $('#confirm-title').textContent = opts.title || 'Are you sure?';
      $('#confirm-message').innerHTML = opts.html || escapeHTML(opts.message || '');
      const yes = $('#confirm-yes');
      const no = $('#confirm-no');
      yes.textContent = opts.confirmText || 'Confirm';
      yes.className = 'btn ' + (opts.danger ? 'btn-danger' : 'btn-primary');

      const done = (val) => {
        root.removeEventListener('confirm:dismissed', onDismiss);
        closeModal(back);
        resolve(val);
      };
      const onDismiss = () => done(false);
      root.addEventListener('confirm:dismissed', onDismiss);
      yes.onclick = () => done(true);
      no.onclick = () => done(false);
      openModal('modal-confirm');
    });
  }

  /* ---------- toasts ---------- */

  function toast(message, type, ms) {
    type = type || 'ok';
    ms = ms || 3500;
    const el = document.createElement('div');
    el.className = 'toast ' + type;
    el.style.setProperty('--toast-ms', ms + 'ms');
    const ic = type === 'error' || type === 'warn' ? 'alert' : 'check';
    el.innerHTML = icon(ic) + '<span>' + escapeHTML(message) + '</span>';
    const box = $('#toasts');
    box.appendChild(el);
    const kill = () => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 260);
    };
    el.addEventListener('click', kill);
    setTimeout(kill, ms);
    return el;
  }

  /* ---------- dropdown ---------- */

  function initDropdown(dd) {
    const btn = $('button[aria-haspopup]', dd) || $('button', dd);
    const menu = $('.dropdown-menu', dd);
    if (!btn || !menu) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = menu.hidden;
      closeAllDropdowns();
      if (willOpen) {
        menu.hidden = false;
        dd.classList.add('open');
        btn.setAttribute('aria-expanded', 'true');
        const first = menu.querySelector('button, [tabindex]');
        if (first) first.focus();
      }
    });
    menu.addEventListener('click', (e) => {
      if (e.target.closest('button[role="menuitem"], .menu-item-label')) {
        closeDropdown(dd);
      }
    });
    menu.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { closeDropdown(dd); btn.focus(); }
    });
  }

  function closeDropdown(dd) {
    const menu = $('.dropdown-menu', dd);
    const btn = $('button[aria-haspopup]', dd);
    menu.hidden = true;
    dd.classList.remove('open');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function closeAllDropdowns() {
    $$('.dropdown').forEach(closeDropdown);
  }

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.dropdown')) closeAllDropdowns();
  });

  /* ---------- tabs ---------- */

  function initTabs(onSwitch) {
    const tabs = $$('.tab');
    const panels = $$('.panel');
    tabs.forEach((t) => {
      t.addEventListener('click', () => switchTab(t.dataset.tab));
    });
    function switchTab(name) {
      tabs.forEach((t) => {
        const on = t.dataset.tab === name;
        t.classList.toggle('active', on);
        t.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      panels.forEach((p) => p.classList.toggle('active', p.id === 'section-' + name));
      if (history && history.replaceState) history.replaceState(null, '', '#' + name);
      if (onSwitch) onSwitch(name);
    }
    U.switchTab = switchTab;
    const hash = (location.hash || '').replace('#', '');
    if (hash && tabs.some((t) => t.dataset.tab === hash)) switchTab(hash);
    return switchTab;
  }

  /* ---------- strength meter ---------- */

  function renderStrength(elBars, elLabel, est) {
    const bars = $$('i', elBars);
    bars.forEach((b, i) => {
      b.className = i < est.score ? ('on-' + est.score) : '';
    });
    if (elLabel) {
      elLabel.textContent = est.bits
        ? est.rating.toUpperCase() + ' · ~' + est.bits + ' bits of entropy'
        : '';
    }
  }

  /* ---------- export ---------- */

  U.$ = $;
  U.$$ = $$;
  U.escapeHTML = escapeHTML;
  U.icon = icon;
  U.openModal = openModal;
  U.closeModal = closeModal;
  U.confirm = confirm;
  U.toast = toast;
  U.initDropdown = initDropdown;
  U.closeAllDropdowns = closeAllDropdowns;
  U.initTabs = initTabs;
  U.renderStrength = renderStrength;

  root.CV = root.CV || {};
  root.CV.ui = U;

})(typeof globalThis !== 'undefined' ? globalThis : this);
