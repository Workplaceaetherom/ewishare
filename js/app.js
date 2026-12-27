/* ============================================================
   CipherVault — app.js
   Bootstrap, rendering, wiring: sections, entry CRUD, security
   dashboard, import/export, install/update flows.
   ============================================================ */

(function (root) {
  'use strict';

  const CV = root.CV;
  const U = CV.ui;
  const $ = U.$;
  const $$ = U.$$;
  const esc = U.escapeHTML;
  const APP_VERSION = '1.0.0';

  let editingId = null;      // id of entry being edited, or null for new
  let currentType = 'login'; // entry type in the editor
  let deferredInstall = null;
  let clipToastShown = 0;

  /* ============================================================ boot */

  document.addEventListener('DOMContentLoaded', init);

  function init() {
    CV.vault.init();
    applyTheme(CV.vault.settings.theme);
    $('#ft-version').textContent = APP_VERSION;

    CV.ui.initTabs();
    CV.ui.initDropdown($('#menu'));

    wireHeader();
    wireVaultUI();
    wireSetupModal();
    wireUnlockModal();
    wireEntryModal();
    wireConfirmBits();
    wireAutoLockModal();
    wireGlobalKeys();
    wirePwaBits();

    CV.vault.on('vault:created', () => toast('Vault created — you are unlocked', 'ok'));
    CV.vault.on('vault:unlocked', () => {
      toast('Vault unlocked', 'ok');
      render();
    });
    CV.vault.on('vault:locked', () => { render(); });
    CV.vault.on('vault:autolocked', () => toast('Auto-locked after inactivity', 'warn'));
    CV.vault.on('vault:changed', () => render());
    CV.vault.on('vault:wiped', () => toast('Vault wiped. All local ciphertext deleted.', 'warn'));
    CV.vault.on('vault:imported', () => { toast('Backup imported — unlock with its passphrase', 'ok'); render(); });
    CV.vault.on('clipboard:cleared', () => toast('Clipboard cleared', 'ok', 2500));

    setInterval(tickSession, 1000);
    CV.vault.startAutoLockWatch();
    render();
    // a locked vault on load: offer the unlock dialog immediately
    if (CV.vault.envelopeNow() && !CV.vault.state.key) openUnlock();
  }

  /* ============================================================ rendering */

  function render() {
    const env = CV.vault.envelopeNow();
    const unlocked = !!CV.vault.state.key;
    const entries = unlocked ? CV.vault.state.entries : null;

    $('#btn-lock').hidden = !unlocked;
    $('#btn-add').hidden = !unlocked;
    $('#search-row').hidden = !unlocked;
    $('#brand-badge').textContent = unlocked ? 'UNLOCKED' : 'AES-256-GCM';

    renderVaultSection(env, unlocked, entries);
    renderSecuritySection(env, unlocked, entries);
    tickSession();
  }

  function renderVaultSection(env, unlocked, entries) {
    const status = $('#vault-status');
    $('#search-row').hidden = !unlocked;

    if (!env) {
      status.textContent = 'No vault on this device yet.';
      renderEmptyState('no-vault');
      $('#entry-list').innerHTML = '';
      $('#search-count').textContent = '';
      return;
    }
    if (!unlocked) {
      status.textContent = 'Locked — ' + (env.meta && env.meta.entries ? env.meta.entries : '?') + ' entries encrypted on this device.';
      renderEmptyState('locked');
      $('#entry-list').innerHTML = '';
      $('#search-count').textContent = '';
      return;
    }

    const q = ($('#search').value || '').trim().toLowerCase();
    const visible = q ? entries.filter((e) => entryMatches(e, q)) : entries;
    status.textContent = entries.length + ' entries · ' + (q ? visible.length + ' match' : 'all shown');
    $('#search-count').textContent = q ? visible.length + ' / ' + entries.length : '';

    if (!entries.length) {
      renderEmptyState('no-entries');
      $('#entry-list').innerHTML = '';
      return;
    }
    $('#empty-state').innerHTML = '';
    if (!visible.length) {
      $('#entry-list').innerHTML = '';
      renderEmptyState('no-match');
      return;
    }

    const sorted = visible.slice().sort((a, b) => {
      if (!!b.favorite !== !!a.favorite) return b.favorite ? 1 : -1;
      return (b.updatedAt || '').localeCompare(a.updatedAt || '');
    });
    $('#entry-list').innerHTML = sorted.map(entryCardHTML).join('\n');
  }

  function entryMatches(e, q) {
    const hay = [
      e.title,
      e.fields && e.fields.username,
      e.fields && e.fields.url,
      e.fields && e.fields.cardholder,
      (e.tags || []).join(' '),
      e.fields && e.fields.notes
    ].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
  }

  function renderEmptyState(kind) {
    const box = $('#empty-state');
    if (kind === 'no-vault') {
      box.innerHTML =
        '<div class="empty-state">' +
        '<svg class="icon icon-lg" aria-hidden="true"><use href="#i-logo"/></svg>' +
        '<h3>Welcome to CipherVault</h3>' +
        '<p class="muted">A zero-server encrypted vault for your logins, cards and notes. ' +
        'Everything is encrypted inside your browser with AES-256-GCM before it is stored.</p>' +
        '<button class="btn btn-primary" id="empty-create">' + U.icon('plus') + '<span>Create your vault</span></button>' +
        '</div>';
      $('#empty-create').addEventListener('click', openSetup);
      return;
    }
    if (kind === 'locked') {
      box.innerHTML =
        '<div class="empty-state">' +
        '<svg class="icon icon-lg" aria-hidden="true"><use href="#i-lock"/></svg>' +
        '<h3>Vault is locked</h3>' +
        '<p class="muted">Your key was dropped from memory. Re-derive it with your master passphrase.</p>' +
        '<button class="btn btn-primary" id="empty-unlock">' + U.icon('unlock') + '<span>Unlock</span></button>' +
        '</div>';
      $('#empty-unlock').addEventListener('click', openUnlock);
      return;
    }
    if (kind === 'no-entries') {
      box.innerHTML =
        '<div class="empty-state">' +
        '<svg class="icon icon-lg" aria-hidden="true"><use href="#i-key"/></svg>' +
        '<h3>No entries yet</h3>' +
        '<p class="muted">Add your first login, card, or secure note — it will be encrypted instantly.</p>' +
        '<button class="btn btn-primary" id="empty-add">' + U.icon('plus') + '<span>Add entry</span></button>' +
        '</div>';
      $('#empty-add').addEventListener('click', () => openEntryModal(null));
      return;
    }
    if (kind === 'no-match') {
      box.innerHTML =
        '<div class="empty-state">' +
        '<svg class="icon icon-lg" aria-hidden="true"><use href="#i-search"/></svg>' +
        '<h3>No matches</h3>' +
        '<p class="muted">Nothing in the vault matches this search.</p>' +
        '</div>';
    }
  }

  /* ---------- entry cards ---------- */

  const TYPE_ICON = { login: 'key', card: 'card', note: 'note' };

  function secretField(label, value, eyeBtn) {
    if (!value) return '';
    return fieldRow(label, '••••••••••', [eyeBtn, copyBtn(value)].filter(Boolean).join(''), 'secret');
  }

  function fieldRow(label, value, actionsHTML, extraCls) {
    if (value == null || value === '') return '';
    return '<div class="efield' + (extraCls ? ' ' + extraCls : '') + '"><dt>' + esc(label) + '</dt>' +
      '<dd><code>' + esc(value) + '</code></dd>' +
      '<div class="efield-actions">' + (actionsHTML || '') + '</div></div>';
  }

  function copyBtn(value) {
    return '<button class="btn btn-ghost btn-square btn-sm" data-copy="' + esc(value) + '" title="Copy">' +
      '<svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg></button>';
  }

  function eyeBtn(value) {
    return '<button class="btn btn-ghost btn-square btn-sm" data-reveal="' + esc(value) + '" title="Show">' +
      '<svg class="icon" aria-hidden="true"><use href="#i-eye"/></svg></button>';
  }

  function entryCardHTML(e) {
    const f = e.fields || {};
    let fields = '';
    if (e.type === 'login') {
      fields = fieldRow('Username', f.username, copyBtn(f.username)) +
        secretField('Password', f.password, eyeBtn(f.password)) +
        fieldRow('Website', f.url, copyBtn(f.url));
    } else if (e.type === 'card') {
      fields = fieldRow('Cardholder', f.cardholder, copyBtn(f.cardholder)) +
        secretField('Card number', f.number, eyeBtn(f.number)) +
        fieldRow('Expiry', f.expiry, copyBtn(f.expiry)) +
        secretField('CVV', f.cvv, eyeBtn(f.cvv));
    }
    const note = f.notes
      ? '<div class="entry-note">' + esc(f.notes) + '</div>'
      : '';
    const tags = (e.tags || []).length
      ? '<div class="tag-chips">' + e.tags.map((t) => '<span class="chip">' + esc(t) + '</span>').join('') + '</div>'
      : '';
    const fav = e.favorite
      ? '<button class="btn btn-ghost btn-square btn-sm is-fav" data-act="fav" title="Unfavorite"><svg class="icon" aria-hidden="true"><use href="#i-star"/></svg></button>'
      : '<button class="btn btn-ghost btn-square btn-sm" data-act="fav" title="Favorite"><svg class="icon" aria-hidden="true"><use href="#i-star"/></svg></button>';
    return '<article class="entry-card" data-id="' + esc(e.id) + '">' +
      '<div class="entry-head">' +
      '<svg class="icon" aria-hidden="true"><use href="#i-' + (TYPE_ICON[e.type] || 'note') + '"/></svg>' +
      '<h3>' + esc(e.title) + '</h3>' +
      '<div class="entry-actions">' + fav +
      '<button class="btn btn-ghost btn-square btn-sm" data-act="edit" title="Edit"><svg class="icon" aria-hidden="true"><use href="#i-edit"/></svg></button>' +
      '<button class="btn btn-ghost btn-square btn-sm" data-act="del" title="Delete"><svg class="icon" aria-hidden="true"><use href="#i-trash"/></svg></button>' +
      '</div></div>' +
      '<dl class="entry-fields">' + fields + '</dl>' +
      note +
      '<div class="entry-foot"><time>' + esc(relativeTime(e.updatedAt)) + '</time>' + tags + '</div>' +
      '</article>';
  }

  function relativeTime(iso) {
    if (!iso) return '';
    const t = new Date(iso).getTime();
    if (!t) return '';
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return 'updated just now';
    if (s < 3600) return 'updated ' + Math.floor(s / 60) + ' min ago';
    if (s < 86400) return 'updated ' + Math.floor(s / 3600) + ' h ago';
    return 'updated ' + Math.floor(s / 86400) + ' d ago';
  }

  /* ---------- security section ---------- */

  function renderSecuritySection(env, unlocked, entries) {
    const kdf = $('#sec-kdf');
    if (env) {
      kdf.textContent = 'PBKDF2-' + env.kdf.hash + ' · ' + env.kdf.iterations.toLocaleString('en-US') + ' iter.';
      $('#sec-salt').textContent = env.kdf.salt;
      $('#sec-size').textContent = CV.vault.envelopeSize().toLocaleString('en-US') + ' chars of ciphertext';
    } else {
      kdf.textContent = '—';
      $('#sec-salt').textContent = '—';
      $('#sec-size').textContent = '—';
    }
    renderHealth(unlocked ? entries : null);
    tickSession();
  }

  function renderHealth(entries) {
    if (entries == null) {
      $('#health-bar-label').textContent = 'Unlock the vault to run the audit.';
      $('#health-total').textContent = '0';
      $('#health-weak').textContent = '0';
      $('#health-reused').textContent = '0';
      $('#health-bar').style.width = '0';
      $('#health-list').innerHTML = '';
      return;
    }
    const logins = entries.filter((e) => e.type === 'login' && e.fields && e.fields.password);
    const weak = [];
    const seen = {};
    const reused = [];
    logins.forEach((e) => {
      const est = CV.crypto.estimateStrength(e.fields.password);
      if (est.bits < 60) weak.push({ id: e.id, title: e.title, bits: est.bits });
      const p = e.fields.password;
      if (seen[p]) { reused.push({ id: e.id, title: e.title }); if (seen[p] !== 'x') { reused.push(seen[p]); seen[p] = 'x'; } }
      else if (seen[p] === undefined) seen[p] = { id: e.id, title: e.title };
    });
    const strongCount = logins.length - new Set(weak.map((w) => w.id)).size;
    $('#health-total').textContent = String(logins.length);
    $('#health-weak').textContent = String(weak.length);
    $('#health-reused').textContent = String(reused.length);
    const pct = logins.length ? Math.round(100 * strongCount / logins.length) : 100;
    $('#health-bar').style.width = pct + '%';
    $('#health-bar-label').textContent = logins.length
      ? pct + '% of logins meet the 60-bit bar' +
        (reused.length ? ' — reused passwords still count as strong alone' : '')
      : 'No logins with passwords yet.';
    const items = [];
    weak.slice(0, 6).forEach((w) => items.push('<li>' + U.icon('alert') + '<span>' + esc(w.title) + ' — ~' + w.bits + ' bits (weak)</span></li>'));
    reused.slice(0, 6).forEach((r) => items.push('<li>' + U.icon('alert') + '<span>' + esc(r.title) + ' — reused password</span></li>'));
    $('#health-list').innerHTML = items.join('');
  }

  function tickSession() {
    const unlocked = !!CV.vault.state.key;
    $('#sess-state').textContent = unlocked ? 'Unlocked' : 'Locked';
    const mins = CV.vault.settings.autoLockMin;
    $('#sess-autolock').textContent = mins > 0 ? 'after ' + mins + ' min idle' : 'disabled (never)';
    const lock = CV.vault.lockoutRemaining();
    $('#sess-fails').textContent = String(CV.vault.failCount()) + (lock > 0 ? ' (locked out ' + Math.ceil(lock / 1000) + ' s)' : '');
    const el = $('#sess-countdown');
    if (!unlocked) { el.textContent = '—'; return; }
    if (mins <= 0) { el.textContent = 'auto-lock off'; return; }
    const remain = Math.max(0, mins * 60000 - CV.vault.idleMs());
    el.textContent = Math.floor(remain / 60000) + 'm ' + Math.floor((remain % 60000) / 1000) + 's';
  }

  /* ============================================================ header wiring */

  function wireHeader() {
    $('#btn-lock').addEventListener('click', () => {
      CV.vault.lock();
      toast('Vault locked', 'ok', 2000);
    });
    $('#btn-install').addEventListener('click', doInstall);

    $$('#main-menu [data-action]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const act = btn.dataset.action;
        if (act === 'tab-vault') U.switchTab('vault');
        else if (act === 'tab-security') U.switchTab('security');
        else if (act === 'tab-guide') U.switchTab('guide');
        else if (act === 'theme') toggleTheme();
        else if (act === 'autolock') openAutoLockModal();
        else if (act === 'install') doInstall();
        else if (act === 'export') doExport();
        else if (act === 'wipe') doWipe();
        e.stopPropagation();
      });
    });

    $('#import-file').addEventListener('change', onImportFile);
    $('#unlock-wipe').addEventListener('click', async () => {
      const yes = await U.confirm({
        title: 'Wipe vault?',
        message: 'Every encrypted entry stored on this device will be deleted permanently. If you have no backup, the data is gone.',
        confirmText: 'Wipe everything', danger: true
      });
      if (yes) { CV.vault.wipe(); }
    });
  }

  function toggleTheme() {
    const next = CV.vault.settings.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    CV.vault.settings.theme = next;
    CV.vault.saveSettings();
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
  }

  /* ============================================================ vault UI wiring */

  function wireVaultUI() {
    $('#btn-add').addEventListener('click', () => openEntryModal(null));
    $('#search').addEventListener('input', render);
    $('#entry-list').addEventListener('click', onEntryListClick);
  }

  function onEntryListClick(e) {
    const card = e.target.closest('.entry-card');
    if (!card) return;
    const id = card.dataset.id;

    const copyBtnEl = e.target.closest('[data-copy]');
    if (copyBtnEl) { doCopy(copyBtnEl.dataset.copy); return; }

    const eyeEl = e.target.closest('[data-reveal]');
    if (eyeEl) {
      const dd = eyeEl.closest('.efield').querySelector('dd code');
      const showing = dd.dataset.shown === '1';
      if (showing) { dd.textContent = '••••••••••'; dd.dataset.shown = '0'; }
      else { dd.textContent = eyeEl.dataset.reveal; dd.dataset.shown = '1'; }
      return;
    }

    const actEl = e.target.closest('[data-act]');
    if (!actEl) return;
    const act = actEl.dataset.act;
    if (act === 'edit') {
      const entry = CV.vault.state.entries.find((x) => x.id === id);
      if (entry) openEntryModal(entry);
    } else if (act === 'del') {
      U.confirm({
        title: 'Delete entry?',
        message: 'This removes the entry "' +
          (CV.vault.state.entries.find((x) => x.id === id) || {}).title +
          '" from the encrypted vault.',
        confirmText: 'Delete', danger: true
      }).then((yes) => {
        if (yes) CV.vault.remove(id).then(() => toast('Entry deleted', 'ok', 2200));
      });
    } else if (act === 'fav') {
      CV.vault.toggleFavorite(id);
    }
  }

  function doCopy(value) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(() => {
        CV.vault.scheduleClipboardClear();
        const now = Date.now();
        if (now - clipToastShown > 4000) {
          clipToastShown = now;
          toast('Copied — clipboard clears in 30 s', 'ok', 2600);
        }
      }).catch(() => toast('Clipboard blocked by the browser', 'warn', 2600));
    } else {
      toast('Clipboard API unavailable', 'warn', 2600);
    }
  }

  /* ============================================================ setup modal */

  function openSetup() {
    $('#setup-pass').value = '';
    $('#setup-pass2').value = '';
    $('#setup-understand').checked = false;
    $('#setup-error').hidden = true;
    U.renderStrength($('#setup-strength'), $('#setup-strength-label'), CV.crypto.estimateStrength(''));
    U.openModal('modal-setup');
    setTimeout(() => $('#setup-pass').focus(), 50);
  }

  function wireSetupModal() {
    $('#setup-pass').addEventListener('input', (e) => {
      U.renderStrength($('#setup-strength'), $('#setup-strength-label'), CV.crypto.estimateStrength(e.target.value));
    });
    $('#setup-pass2').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#setup-create').click(); });
    $('#setup-create').addEventListener('click', async () => {
      const p1 = $('#setup-pass').value;
      const p2 = $('#setup-pass2').value;
      const err = (msg) => {
        const el = $('#setup-error');
        el.textContent = msg;
        el.hidden = false;
      };
      $('#setup-error').hidden = true;
      if (p1.length < 10) return err('Use at least 10 characters — this key protects everything.');
      if (p1 !== p2) return err('The two passphrases do not match.');
      if (!$('#setup-understand').checked) return err('Please tick the box confirming you accept no recovery.');

      const btn = $('#setup-create');
      btn.disabled = true;
      btn.textContent = 'Deriving key…';
      try {
        await CV.vault.createVault(p1);
        U.closeModal('modal-setup');
      } catch (ex) {
        err('Crypto error: ' + ex.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Create vault';
      }
    });
  }

  /* ============================================================ unlock modal */

  function openUnlock() {
    $('#unlock-pass').value = '';
    $('#unlock-error').hidden = true;
    const lock = CV.vault.lockoutRemaining();
    $('#unlock-hint').textContent = lock > 0
      ? 'Too many failed attempts — locked out for ' + Math.ceil(lock / 1000) + ' more seconds.'
      : 'Enter your master passphrase to derive the key.';
    U.openModal('modal-unlock');
    if (lock === 0) setTimeout(() => $('#unlock-pass').focus(), 50);
  }

  function wireUnlockModal() {
    $('#unlock-submit').addEventListener('click', doUnlock);
    $('#unlock-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') doUnlock(); });
  }

  async function doUnlock() {
    const pass = $('#unlock-pass').value;
    if (!pass) return;
    const errEl = $('#unlock-error');
    errEl.hidden = true;
    const btn = $('#unlock-submit');
    btn.disabled = true;
    btn.textContent = 'Checking…';
    try {
      await CV.vault.unlock(pass);
      $('#unlock-pass').value = '';
      U.closeModal('modal-unlock');
    } catch (ex) {
      if (ex.code === 'lockout') {
        errEl.textContent = 'Locked out: try again in ' + ex.seconds + ' s.';
      } else if (ex.code === 'bad-pass') {
        const left = ex.fails.count - 5;
        errEl.textContent = 'Wrong passphrase' + (ex.fails.count >= 5 ? ' — lockout escalating' : ' (' + ex.fails.count + ' failed)');
      } else {
        errEl.textContent = 'Error: ' + ex.message;
      }
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Unlock';
    }
  }

  /* ============================================================ entry modal */

  const FIELD_INPUTS = {
    login: ['f-title', 'f-username', 'f-password', 'f-url', 'f-notes', 'f-tags'],
    card: ['f-title', 'f-cardholder', 'f-number', 'f-expiry', 'f-cvv', 'f-notes', 'f-tags'],
    note: ['f-title', 'f-notes', 'f-tags']
  };

  function openEntryModal(entry) {
    editingId = entry ? entry.id : null;
    currentType = entry ? entry.type : 'login';
    $('#entry-modal-title').textContent = entry ? 'Edit entry' : 'New entry';
    FIELD_INPUTS[currentType].forEach((id) => { const el = $('#' + id); if (el) el.value = ''; });
    // password fields return to hidden state
    ['#f-password', '#f-number', '#f-cvv'].forEach((sel) => {
      const el = $(sel);
      el.type = 'password';
      const eye = el.parentElement.querySelector('[data-eye]');
      if (eye) { eye.title = 'Show'; eye.querySelector('use').setAttribute('href', '#i-eye'); }
    });
    if (entry) {
      const f = entry.fields || {};
      $('#f-title').value = entry.title || '';
      if (entry.type === 'login') {
        $('#f-username').value = f.username || '';
        $('#f-password').value = f.password || '';
        $('#f-url').value = f.url || '';
      } else if (entry.type === 'card') {
        $('#f-cardholder').value = f.cardholder || '';
        $('#f-number').value = f.number || '';
        $('#f-expiry').value = f.expiry || '';
        $('#f-cvv').value = f.cvv || '';
      }
      $('#f-notes').value = f.notes || '';
      $('#f-tags').value = (entry.tags || []).join(', ');
    }
    $('#entry-error').hidden = true;
    $('#generator').hidden = true;
    setTypeUI(currentType);
    U.openModal('modal-entry');
    setTimeout(() => $('#f-title').focus(), 50);
  }

  function setTypeUI(type) {
    currentType = type;
    $$('.seg-btn').forEach((b) => {
      const on = b.dataset.type === type;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $$('[data-fields]').forEach((g) => { g.hidden = g.dataset.fields !== type; });
  }

  function wireEntryModal() {
    $$('.seg-btn').forEach((b) => b.addEventListener('click', () => setTypeUI(b.dataset.type)));
    $('#entry-save').addEventListener('click', saveEntry);
    $('#btn-generator').addEventListener('click', () => {
      const gen = $('#generator');
      gen.hidden = !gen.hidden;
      if (!gen.hidden) updateGenPreview();
    });
    $('#gen-close').addEventListener('click', () => { $('#generator').hidden = true; });
    ['gen-len', 'gen-upper', 'gen-lower', 'gen-digits', 'gen-symbols', 'gen-ambig'].forEach((id) => {
      $('#' + id).addEventListener('input', updateGenPreview);
    });
    $('#gen-use').addEventListener('click', () => {
      const pw = $('#gen-preview').textContent;
      if (!pw) return;
      const input = $('#f-password');
      input.value = pw;
      input.type = 'password';
      $('#generator').hidden = true;
      toast('Password filled in', 'ok', 2000);
    });
  }

  function updateGenPreview() {
    const opts = {
      upper: $('#gen-upper').checked,
      lower: $('#gen-lower').checked,
      digits: $('#gen-digits').checked,
      symbols: $('#gen-symbols').checked,
      excludeAmbiguous: $('#gen-ambig').checked
    };
    const len = parseInt($('#gen-len').value, 10) || 20;
    $('#gen-len-val').textContent = String(len);
    try {
      const pw = CV.crypto.genPassword(len, opts);
      $('#gen-preview').textContent = pw;
      $('#gen-bits').textContent = '~' + CV.crypto.estimateStrength(pw).bits + ' bits';
    } catch (ex) {
      $('#gen-preview').textContent = '';
      $('#gen-bits').textContent = ex.message;
    }
  }

  async function saveEntry() {
    const title = $('#f-title').value.trim();
    const err = (m) => { const el = $('#entry-error'); el.textContent = m; el.hidden = false; };
    $('#entry-error').hidden = true;
    if (!title) return err('A title is required.');

    const tags = $('#f-tags').value.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
    const fields = {};
    if (currentType === 'login') {
      fields.username = $('#f-username').value.trim();
      fields.password = $('#f-password').value;
      fields.url = $('#f-url').value.trim();
    } else if (currentType === 'card') {
      fields.cardholder = $('#f-cardholder').value.trim();
      fields.number = ($('#f-number').value || '').replace(/\s+/g, '');
      fields.expiry = $('#f-expiry').value.trim();
      fields.cvv = $('#f-cvv').value.trim();
    }
    fields.notes = $('#f-notes').value;

    const existing = editingId ? CV.vault.state.entries.find((x) => x.id === editingId) : null;
    const entry = {
      id: existing ? existing.id : uuid(),
      type: currentType,
      title,
      tags,
      favorite: existing ? !!existing.favorite : false,
      createdAt: existing ? existing.createdAt : new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      fields
    };

    const btn = $('#entry-save');
    btn.disabled = true;
    btn.textContent = 'Encrypting…';
    try {
      await CV.vault.upsert(entry);
      U.closeModal('modal-entry');
      toast(editingId ? 'Entry updated' : 'Entry added — encrypted', 'ok', 2400);
    } catch (ex) {
      err('Could not save: ' + ex.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Save entry';
    }
  }

  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return CV.crypto.toB64(CV.crypto.randomBytes(16)).replace(/[^a-zA-Z0-9]/g, '');
  }

  /* ============================================================ misc modals */

  function wireConfirmBits() { /* confirm logic lives in ui.confirm */ }

  function openAutoLockModal() {
    const val = String(CV.vault.settings.autoLockMin);
    $$('input[name="autolock-opt"]').forEach((r) => { r.checked = r.value === val; });
    $('#autolock-note').textContent = '';
    U.openModal('modal-autolock');
  }

  function wireAutoLockModal() {
    $('#autolock-save').addEventListener('click', () => {
      const r = $('input[name="autolock-opt"]:checked');
      const v = r ? parseInt(r.value, 10) : 5;
      CV.vault.settings.autoLockMin = v;
      CV.vault.saveSettings();
      U.closeModal('modal-autolock');
      toast('Auto-lock: ' + (v > 0 ? v + ' min' : 'never'), 'ok', 2400);
      tickSession();
    });
  }

  /* ============================================================ export / import / wipe */

  async function doExport() {
    const env = CV.vault.envelopeNow();
    if (!env) return toast('No vault to export', 'warn');
    if (CV.vault.state.key) {
      try { await CV.vault.persist(); } catch (e) { /* export the stored copy */ }
    }
    const json = CV.vault.exportJSON();
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const fname = 'ciphervault-backup-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
      '-' + pad(d.getHours()) + pad(d.getMinutes()) + '.json';
    const blob = new Blob([json], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('Backup downloaded — it is ciphertext only', 'ok');
  }

  function onImportFile(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = ''; // allow re-selecting the same file
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      let envPreview = '';
      try {
        const env = JSON.parse(String(reader.result));
        envPreview = ' (' + (env.meta && env.meta.entries ? env.meta.entries : '?') + ' entries, created ' +
          (env.meta && env.meta.createdAt ? env.meta.createdAt.slice(0, 10) : '?') + ')';
      } catch (err) { return toast('Not a valid backup file', 'error'); }
      const yes = await U.confirm({
        title: 'Import backup?',
        message: 'This replaces the vault on this device' + envPreview +
          '. Export your current vault first if you want to keep it.',
        confirmText: 'Replace vault', danger: true
      });
      if (!yes) return;
      try {
        CV.vault.importJSON(String(reader.result));
        CV.vault.lock();
      } catch (err) {
        toast('Import failed: ' + err.message, 'error');
      }
    };
    reader.onerror = () => toast('Could not read the file', 'error');
    reader.readAsText(file);
  }

  async function doWipe() {
    const env = CV.vault.envelopeNow();
    if (!env) return toast('No vault on this device', 'warn', 2400);
    const yes = await U.confirm({
      title: 'Wipe vault?',
      message: 'Every encrypted entry stored on this device will be deleted permanently. Without a backup the data is gone.',
      confirmText: 'Wipe everything', danger: true
    });
    if (yes) CV.vault.wipe();
  }

  /* ============================================================ global keys + PWA */

  function wireGlobalKeys() {
    document.addEventListener('keydown', (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
      if (e.key === '/' && !typing) {
        if ($('#search-row').hidden) return;
        e.preventDefault();
        $('#search').focus();
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'l' || e.key === 'L') && CV.vault.state.key) {
        e.preventDefault();
        CV.vault.lock();
        toast('Vault locked', 'ok', 2000);
      }
    });
    root.addEventListener('offline', () => setOnline(false));
    root.addEventListener('online', () => setOnline(true));
    setOnline(navigator.onLine);
  }

  function setOnline(on) {
    const badge = $('#online-badge');
    badge.classList.toggle('offline', !on);
    $('#online-text').textContent = on ? 'Online' : 'Offline';
  }

  function wirePwaBits() {
    root.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstall = e;
      $('#btn-install').hidden = false;
    });
    root.addEventListener('appinstalled', () => {
      $('#btn-install').hidden = true;
      deferredInstall = null;
      toast('CipherVault installed', 'ok');
    });

    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').then((reg) => {
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (nw) nw.addEventListener('statechange', () => {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              toast('Update available — reload to apply', 'ok', 6000);
            }
          });
        });
      }).catch((err) => {
        // non-fatal: the app still runs, just without offline caching
        console.warn('SW registration failed:', err);
      });
    }
  }

  function doInstall() {
    if (deferredInstall) {
      deferredInstall.prompt();
      deferredInstall.userChoice.then(() => { deferredInstall = null; });
    } else {
      toast('Use your browser menu: "Install app" / "Add to Home Screen"', 'warn', 4500);
    }
  }

  function toast(msg, type, ms) { U.toast(msg, type, ms); }

})(typeof globalThis !== 'undefined' ? globalThis : this);
