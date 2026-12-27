# Ewishare — rooms, chat, files & films (installable PWA)

Create a room, give people the join code, and everyone in the room can chat,
send files and watch films together — from any phone or computer. The host
controls downloads, sees exactly who joined, and can remove or block anyone.

Zero dependencies: the backend is a single Node file using only built-ins,
and the front-end is plain HTML/CSS/JS. It is a proper PWA: installable,
offline-capable shell, icons, manifest, service worker.

## Two ways it runs (this is the core design)

| | Server mode | Local mode |
| --- | --- | --- |
| Where | `node server.js` — your machine, a VPS, Render/Railway/Fly.io | GitHub Pages, any static host |
| Rooms shared between devices | **yes** — people join with the code from anywhere | no — this device only |
| Files & films | stored on the server, streamed with seeking (HTTP Range) | stored in your browser (IndexedDB) |
| Member list, blocking, passwords | **real**, enforced by the server | same device only |
| PWA install / offline | yes | yes, fully offline |

The app detects the mode by calling `/api/health` and adapts honestly —
nothing is faked either way.

## Repo contents

- `index.html` — all pages: Rooms, Files, Film, Chat, People & Blocked, Help
- `styles.css` — the glassy dark design system
- `app.js` — all page logic: modals, dropdowns, toasts, uploads with
  progress, film player, live chat with polling + unread badge, download
  toggle, member lists, IndexedDB persistence, optional end-to-end encryption
- `server.js` — the real backend (rooms, codes, passwords, chat, uploads,
  Range streaming, host controls, rate limits, security headers)
- `sw.js`, `manifest.webmanifest`, `icons/` — the PWA
- `test/run.mjs` — automated API + crypto + upload-abort test suite
  (`node test/run.mjs`)
- `package.json`, `.gitignore`, `.nojekyll`, `README.md`, `CHANGES.md`

## Put it on GitHub Pages (local mode)

1. Push every file of this repo to a GitHub repository.
2. Repo → Settings → Pages → Branch `main`, folder `/ (root)` → Save.
3. Open `https://your-name.github.io/ewishare/`.

That link runs the PWA in local mode: install it, create rooms, send files,
host films — all on your own device, persisted in your browser, working
offline. Other people cannot join through GitHub Pages because GitHub Pages
never executes a backend. That is a GitHub limit, not a missing file.

## Do I need Cloudflare too?

**No.** GitHub alone is enough for the site itself, and adding Cloudflare
Pages would not give you the full version either — Cloudflare Pages is
static-only, exactly like GitHub Pages, so `server.js` never executes there.
What the full version needs is a **Node host**:

- **Render / Railway / Fly.io** (free tiers) — connect this same GitHub repo,
  start command `npm start`, attach a persistent disk for the `data` folder.
- **Your own machine / VPS** — `node server.js`, open `http://localhost:3000`.

Cloudflare remains *optional* and useful only for: a custom domain / CDN in
front of your Node host, or a Cloudflare Tunnel if you run the server at
home. It is never required.

Summary: GitHub = fine for the PWA + local mode · Node host = required for
real shared rooms · Cloudflare = optional extra.

## Security model (read this once)

- Room passwords: salted **scrypt** hashes, **timing-safe** comparison.
- Sessions: 256-bit random cookies, `HttpOnly`, `SameSite=Lax`, `Secure`
  behind HTTPS.
- Rate limits (per IP): 10 failed joins / 15 min, 300 API calls / min,
  30 session changes / min, 20 uploads / min, 10 room creations / min,
  30 chat messages / min.
- Caps: 50 rooms per user, 500 files per room, 500 messages per room
  (oldest trimmed), 10 GB per file, 1 MB JSON bodies.
- Headers on every response: CSP, `nosniff`, `DENY` framing, no referrer,
  no camera/mic/geo.
- Only the host ever receives the member list. The download toggle is
  **enforced by the server** — when it is off, the server refuses download
  requests, it does not merely hide a button.
- **Optional end-to-end encryption for file rooms**: AES-GCM-256, key
  derived with PBKDF2-SHA-256 (420,000 iterations). The passphrase never
  leaves the browser; the server stores ciphertext only. Films cannot be
  encrypted (streaming with seeking needs plain bytes). If you forget the
  passphrase, nobody — including the host — can recover the files.
- **Room chat**: everyone in the room can write; the page polls every few
  seconds so messages arrive live, with an unread badge on the Chat tab.
  Only room members can read or write — removed/blocked people are cut off
  immediately. Chat is stored as-is on the server (NOT end-to-end encrypted —
  only files can be). Only the host can clear the chat; deleting the room
  deletes its chat. Local mode: chat persists in your browser like rooms
  and files.
- Local mode keeps everything in your browser (IndexedDB); nothing is
  uploaded anywhere.

## Tests

`node test/run.mjs` spins up the server on a random port with a temporary
data folder and runs ~80 assertions: auth, rooms, join, uploads, HTTP Range
(including suffix ranges and 416), download-toggle enforcement, chat
(send/list/polling-after/clear/permissions/persistence), member
remove/block/unblock, leave, delete (files AND chat cleanup), caps, rate
limits, security headers, static/PWA assets, HEAD requests, aborted uploads
(partial files must not be registered), and the WebCrypto round-trip used for
E2EE.

## Rules built in

- Downloads are OFF by default: no download button for anyone and the server
  refuses download requests. Films still play. The host turns downloads on.
- Only the host sees who joined. Remove = out, but the code still works.
  Block = the code stops working until unblocked.
- Deleting a file removes it from the room immediately, for everyone.

See `CHANGES.md` for everything that was fixed and added in this version.
