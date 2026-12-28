# eWiShare 2.0 — rooms, chat, files & films, hosted by YOU

Every file of eWiShare is in this folder. Nothing is a placeholder, nothing is faked:
the two modes below are detected honestly by the app itself (it asks `api/health` —
if no server answers, it says "Local mode" in the header).

```
The short version:
  GitHub Pages  ->  local mode: rooms work on YOUR device only.
  node server.js  ->  YOUR DEVICE IS THE SERVER: everyone joins for real,
                     from any phone, computer or country on your network.
  You never need Cloudflare. You never need any third-party service.
```

## What's inside

| File | What it is |
| --- | --- |
| `index.html` | the whole app: Rooms, Chat, Send Files, Host Film, People & Blocked, Help + age gate |
| `styles.css` | the glassy, silky, responsive design (desktop side-rail, mobile bottom tabs, auto-adaptive) |
| `app.js` | app logic: rooms, chat with polling, uploads with progress + speed, film player, host controls |
| `ui.js` | toasts (ONE at a time, X button, swipe-to-dismiss), modals, dropdowns |
| `util.js` | pure helpers (shared with the test-suite) |
| `server.js` | **the real backend** — zero dependencies, Node built-ins only |
| `sw.js` + `manifest.webmanifest` | PWA: installable, offline app shell |
| `terms.html`, `privacy.html` | Terms & Conditions and Privacy Policy (age, platform-liability, per-law notes) |
| `icons/` | app icons |
| `tests/` | unit tests (`node --test tests/unit.test.mjs`) and a full 2-device browser E2E (`tests/e2e.py`) |
| `start.sh` / `start.bat` | one-command launcher for your device |

## Mode 1 — GitHub Pages (static, local mode)

1. Create a GitHub repository (for example `ewishare`).
2. Add file → Upload files → upload **every file in this folder** (not the folder itself), commit.
3. Settings → Pages → Branch: `main`, folder: `/ (root)` → Save.
4. Your link looks like `https://your-name.github.io/ewishare/`.

That link runs in **local mode**: rooms, chat, files and films work on one device only,
because GitHub Pages only serves files and never runs a backend. That is a GitHub
limit, stated plainly in the app itself — nothing is faked to look otherwise.

## Mode 2 — YOUR DEVICE IS THE SERVER (full version)

This is the answer to "GitHub can't host films — can't my device be the server?"
**Yes — that is exactly what eWiShare is built for.** One command, no install step,
no dependencies, no Cloudflare, no third-party anything:

1. Install Node.js 18+ (nodejs.org) on your computer.
2. In this folder run:
   `node server.js` (or `npm start`, or double-click `start.bat` on Windows,
   `sh start.sh` on macOS/Linux).
3. It prints:
   - `http://localhost:3000` for you
   - a Wi-Fi address like `http://192.168.x.x:3000` for **everyone on the same network**
4. Open that address on the phones/computers of the people who should join, create a
   room, give them the code (and password, if you set one). Chat, files and films are
   real, shared, and stream with seek.

Everything runs through **your** machine — eWiShare has no cloud, the buck stops with
you. Uploads and room data live in `data/` next to `server.js`; keep that folder to
keep rooms across restarts.

### For the whole world (optional)

Keep your device as the server and put a tunnel in front of it
(`cloudflared tunnel`, `ngrok`) — or deploy this same folder to any Node host
(Render / Railway / Fly.io / a VPS, `npm start`). Same code, same rules.

> PWA note: offline install works on `localhost` and HTTPS. Over plain HTTP on a LAN
> address the app works fully but the browser will not register the offline
> service worker. Browsers' rule, not a missing file.

## Rules built in

- **Downloads are OFF by default**: no download button for anyone, and the server
  refuses download requests while off. Films still play. The host flips the switch.
- **Only the host sees who joined.** Remove = out, but the code still works.
  Block = the code stops working for them until unblocked.
- **Room passwords** are stored only as salted scrypt hashes (constant-time compare).
- **Chat** lives in the room while it exists; the host can clear it.
- **Deleting a room** deletes its files immediately, for everyone.
- **One toast at a time** — new replaces old, X to close, swipe it away.
- **Age gate + Terms & Privacy** (13+, 16+ where local law requires, e.g. EEA/UK).

## Security checklist (what's actually implemented)

- Strict CSP (`default-src 'self'`, no external script/style/font — zero third-party code).
- All user text HTML-escaped before render (chat, names, file names).
- HttpOnly + SameSite=Lax session cookies; random 256-bit tokens.
- scrypt-hashed room passwords; brute-force rate limiting (30 session/join per IP/minute).
- Path-traversal guard + `data/` never web-served; downloads enforced server-side.
- HTTP Range streaming for films (seek works, `Content-Disposition` controlled).
- Honest limits: chat/uploads are not E2E encrypted — the host's server holds them
  (like any self-hosted service). Stated in the Privacy Policy, no smoke screens.

## Legal pages

`terms.html` and `privacy.html` are full documents: age (13+ / 16+ EEA-UK), platform
responsibility ("the software is a platform; users are responsible for what they
share"), prohibited content, takedown, liability, jurisdiction notes. They are serious
templates, not legal advice — **fill the `[BRACKETED]` fields** (operator contact,
jurisdiction) before relying on them, and have a lawyer review for public use.

## Tests (aggressive, real)

- `node --test tests/unit.test.mjs` — spins the real server on a random port and tests
  the full API: session, create/join, wrong password, uploads, Range streaming,
  download enforcement, member block/unblock, chat, traversal guards, static serving.
- `python3 tests/e2e.py` — two full browser contexts (host + guest) on the real server:
  age gate, create room, join with code, chat both ways, file upload + download
  toggle enforcement, film upload + watch, block a guest, screenshot desktop + mobile.
  Requires `playwright` (`pip install playwright && playwright install chromium`).

## License / ownership

The copy is yours; the folder contains no viral license file. Keep it, fork it, host it.
