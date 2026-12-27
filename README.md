# CipherVault — encrypted vault PWA

A zero-server, installable, offline-first vault for logins, cards and secure notes.
All cryptography happens locally in your browser with the native WebCrypto engine.
There is no backend, no account, no tracking, and no network calls after load.

- **Cipher:** AES-256-GCM (authenticated encryption), 128-bit tag
- **Key derivation:** PBKDF2-SHA-256, 600,000 iterations, random 128-bit salt
- **Storage:** localStorage holds *ciphertext only*; the key lives in memory and is dropped on lock
- **Extras:** idle auto-lock, unlock brute-force throttle, clipboard auto-clear (30 s), CSPRNG password generator, encrypted export/import, password health audit
- **PWA:** manifest + service worker, installable, fully offline after first load

---

## Do I need Cloudflare, or is GitHub enough?

**GitHub Pages alone is enough — you do not need Cloudflare.**

Why: CipherVault is 100% client-side. A PWA is installable and can register a service worker as long as it is served over **HTTPS**, and GitHub Pages already serves everything over HTTPS (`https://<user>.github.io/<repo>/`). This project uses only relative paths (`./`, `css/…`, `js/…`), so it works unchanged at a repository sub-path.

Cloudflare becomes useful only if you later want:
- a **custom domain** (e.g. `vault.yourname.com`) — free plan DNS works
- **CDN edge-caching** for global speed (Pages already uses Fastly, honestly fine)
- a **backend API** (Workers) — CipherVault deliberately has none

If you ever add a backend, you must then move off GitHub Pages (it is static-only) — Cloudflare Pages + Workers is the natural choice at that point.

## Deploy to GitHub Pages (5 minutes)

1. Create a repository on GitHub (e.g. `ciphervault`).
2. Push these files to the default branch:
   ```
   git init
   git add .
   git commit -m "CipherVault v1.0.0"
   git branch -M main
   git remote add origin https://github.com/<user>/ciphervault.git
   git push -u origin main
   ```
3. GitHub → your repo → **Settings → Pages** → Build and deployment →
   Source: **Deploy from a branch** → Branch: `main` / `(root)` → Save.
4. Wait ~1 minute. Your app is at `https://<user>.github.io/ciphervault/` — open it,
   open the menu, and you should see the app; DevTools → Application → Manifest + Service Worker.
5. To update: push new commits. Bump `VERSION` in `sw.js` so browsers refresh their cache
   (the app also toasts "Update available" when a new service worker is ready).

`.nojekyll` is included so GitHub Pages serves files as-is.

## Run locally

```
cd ciphervault
python3 -m http.server 8013
# open http://localhost:8013/
```
A service worker requires http(s) — it will register on localhost; it will not start
from a `file://` URL. Opening `index.html` directly still works, minus offline caching.

## File structure

```
ciphervault/
  index.html          app shell: header, tabs (Vault / Security / Guide), modals, SVG sprite
  css/styles.css      dark + light themes, responsive, no CSS frameworks
  js/crypto.js        WebCrypto: PBKDF2, AES-GCM, generator, entropy estimator
  js/vault.js         vault state machine: create/unlock/lock/persist, throttle, auto-lock
  js/ui.js            modals (focus-trapped), dropdown, toasts, tabs, HTML escaping
  js/app.js           wiring, rendering, health audit, export/import, install flow
  sw.js               service worker: precache + stale-while-revalidate
  manifest.json       PWA manifest (relative start_url — sub-path safe)
  icons/              real PNG icons (regular + maskable + apple-touch)
  .nojekyll          tells GitHub Pages not to process the site
  LICENSE             MIT
```

## Security notes — what is true and what is not

True:
- Every byte in localStorage is AES-256-GCM ciphertext (open DevTools → Application → localStorage and look: no plaintext).
- The key is derived from your passphrase and never persisted; locking drops it.
- Content-Security-Policy: `default-src 'self'` — outbound requests are blocked at the browser level. Zero requests happen after page load.
- Export files are ciphertext; safe to store anywhere.
- Failed unlocks escalate a lockout (30 s → 60 s → … capped 5 min) within the browser session.

Honest limits:
- This is a client-side app: a compromised browser or OS defeats any in-page crypto.
- localStorage is per-browser, per-device, and a "wipe site data" in browser settings erases the vault — export backups.
- The passphrase cannot be recovered. There is no reset, no hint, no backdoor — that is the design, not a bug.
- Clipboard auto-clear is best-effort (browser APIs are async and may be denied).
- Auto-lock is a convenience, not a hard security boundary; close the app or press Ctrl+L when you step away.

## Testing performed on this build

- Node unit tests of the exact crypto module shipped in `js/crypto.js`:
  round-trip, wrong-passphrase rejection, tampered-ciphertext rejection, AAD mismatch rejection,
  IV uniqueness, PBKDF2 determinism, unbiased generator charset guarantees, entropy estimator.
- Static checks: `node --check` on all JS, manifest JSON validity, PNG icon dimensions, every
  referenced asset exists, CSP meta present, service-worker precache list matches real files.
- Browser end-to-end: create vault, add entry, verify localStorage holds no plaintext, lock,
  failed unlock, correct unlock, persistence across reload.

## License

MIT — see LICENSE.
