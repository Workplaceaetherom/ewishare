# Changelog

## v2.1 — room chat (messaging)

- **Chat page**: everyone in a room can write messages; new messages arrive
  live (3 s polling, throttled to ~12 s when the tab is hidden). Unread
  badge on the Chat tab; cleared when you open the page.
- **Server API**: `POST /api/rooms/:id/messages` (members only, 1–500 chars,
  30 messages/min/IP), `GET /api/rooms/:id/messages?after=seq` (polling —
  returns only newer messages, capped at 200 per response),
  `POST /api/rooms/:id/messages/clear` (host only). Messages persist in
  `db.json` with a monotonic `msgSeq`; 500 per room (oldest trimmed);
  deleting a room deletes its chat. `messageCount` added to room detail.
- **Local mode**: chat works too — messages persist in IndexedDB
  (schema v2 adds a `messages` store; existing data upgrades in place).
- **Honesty**: chat is NOT end-to-end encrypted (only files can be) — stated
  plainly in the UI, README and Help page.
- General per-IP API limit raised 120 → 300/min (chat polling included;
  sensitive routes keep their own tighter limits).

Bugs found during browser testing and fixed in v2.1:

- **Toasts blocked clicks on the UI beneath them.** The toast stack sits at
  the bottom-right and overlapped the chat Send button — a click on Send
  right after a toast appeared hit the toast instead. Toasts (and their
  container) are now `pointer-events: none`; only a toast's own action
  button (e.g. "Copy code") remains clickable.
- **A reload forgot which room was open.** After a refresh the room,
  chat history, live updates and unread badge were all gone until you
  re-opened the room by hand. The app now remembers the last open room
  (localStorage) and reopens it in the background — keeping whatever page
  you were on — and forgets it when you leave or delete the room.
- **Room name and empty-state messages** now match the actual page state.

## v2.0

Honest list of what was broken in the previous version and what changed.
Every bug below was reproduced or verified by code inspection, then fixed
and covered by `test/run.mjs` where automatable.

## Bugs fixed

1. **Aborted uploads registered as complete files** (`server.js`). If the
   connection died mid-upload, the partial file was written to disk and
   registered in the room as if it were the whole file — silent data
   corruption. Now aborted/too-big/empty uploads are deleted from disk and
   never registered.
2. **Broken suffix HTTP ranges** (`server.js`). `Range: bytes=-500` (last
   500 bytes) was parsed as `bytes=0-500`, so seeking near the end of a
   film returned the wrong bytes. Single-range parsing is now correct;
   multi/invalid ranges fall back to a full response per RFC 9110.
3. **Double-response risk on upload errors** (`server.js`). `tooBig` could
   try to respond twice (destroy + finish events). All upload responses now
   go through a once-guard, and destroyed responses are never written to.
4. **No HEAD support** (`server.js`). HEAD on pages/files now returns the
   same headers with no body.
5. **Brute-force was unlimited** (`server.js`). Room codes (6 chars) and
   room passwords could be guessed without any limit. Added per-IP limits
   (10 failed joins / 15 min; 120 API req/min; 30 session changes/min;
   20 uploads/min; 10 room creations/min) plus caps (50 rooms/user,
   500 files/room).
6. **Missing security headers** (`server.js`). No CSP, no nosniff, no
   frame-deny, no referrer policy, no permissions policy. All added on every
   response (API and static).
7. **Session cookie never set `Secure`** (`server.js`). Behind an HTTPS
   proxy the cookie lacked the Secure flag. Now auto-detected from
   `X-Forwarded-Proto`.
8. **Local mode lost all data on reload** (`app.js`). Rooms/files/films were
   in-memory only. Now persisted in IndexedDB (file bytes as blobs; E2EE
   rooms store ciphertext only) and survive reloads and offline use.
9. **Object URL leaks** (`app.js`). Deleting files/rooms never revoked
   blob URLs. Fixed.
10. **Fake drop zones** (`index.html`). The `.drop` zones looked like drag &
    drop but accepted clicks only. Real drag & drop added.
11. **Stray CSS brace** (`styles.css`) — cosmetic, removed.
12. **Room deletion confirm was a 4-second double-click trick** (`app.js`).
    Replaced with real confirmation dialogs (also for leave/block), ESC and
    backdrop close, focus management.
13. **Name lost between visits** — persisted to `localStorage`.
14. **`uncaught` socket errors could crash the server** — upload streams now
    clean up and respond once.

## Added in v2.0

- **PWA**: `manifest.webmanifest`, `sw.js` (offline app shell, versioned
  caches), full icon set (192/512/maskable/apple/ico + SVG), install button,
  offline banner, mobile bottom navigation with safe-area insets.
- **Optional end-to-end encryption for file rooms**: AES-GCM-256 +
  PBKDF2-SHA-256 (420k iterations) in the browser; passphrase never sent;
  server stores ciphertext; decrypt-on-save on every device that knows the
  passphrase. Films are excluded (documented, not hidden).
- **Modern UI/UX**: modal dialogs (create/join/confirm/unlock), dropdown
  menus on rooms and files, toast notifications with actions, segmented
  controls, password reveal + random generator buttons, SVG icon set,
  avatars, badges, empty states, drag & drop upload zones, reduced-motion
  support, focus-visible states, aria labels/roles.
- **Hash routing** (`#rooms` etc.) so browser back/forward and PWA
  shortcuts work.
- **Server**: serves the PWA assets with correct MIME types and cache
  headers; 404 page; 405 for non-GET static; `EWISHARE_DATA` env override
  (used by tests and hosts with mounted disks).
- **Test suite**: `node test/run.mjs`.

## Compatibility

- Same API and same `data/db.json` format as v1 — an existing data folder
  keeps working. New fields (`e2ee`, `hasPassword`) are additive.
- Old browsers: the app targets the same baseline as before (ES2017+,
  all evergreen browsers).
