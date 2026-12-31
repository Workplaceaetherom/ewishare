# eWiShare

Encrypted, serverless peer-to-peer film screenings, chat and file sharing — straight from your phone. **Any device can be the server.** No backend, no cloud, no account, no tracking.

## How it works
1. **Host:** tap **Be the Server** → an invite QR appears.
2. **Guests:** tap **Join a Session** → scan the invite QR (or paste the code) → a reply QR appears.
3. **Host:** tap **Scan guest reply** (or paste the reply) → connected. Each guest repeats step 2-3. Chat, films and files flow directly between devices (WebRTC), end-to-end encrypted with AES-256-GCM.

## Films (the big one)
- **Host a Film** is its own section: choose a movie, guests get a gallery with poster, title and size, and watch in the **original quality** in a locked 16:9 player.
- **WebM/MKV** stream instantly on demand (memory-bounded MSE). **MP4/MOV** cache to the browser's private disk storage (OPFS) then play — both survive 10GB+ files, nothing is loaded into RAM.
- **Downloads only if the host allows them** — toggle "Downloads allowed" per film. Without it, guests can still watch the whole film as long as the host keeps hosting.
- **Host stops → everyone is notified** and playback ends. The host's background notification shows the session is running and can **end it from the notification** or in-app.

## Robustness
- Heartbeat pings detect any leaver in ≤ 12s (usually instantly) and everyone is notified.
- Full ICE candidates (LAN + public) are baked into the invite QR so connections survive network changes.
- Backpressure-controlled chunked transfer (bounded send buffer, disk write-through) — memory stays flat even on 10GB+ files.

## Files
Any size, any type. Guests can save to disk (File System Access) or to the app's private cache. Chunk size and STUN servers configurable in Settings.

## Run / deploy
- **Locally:** host a static server (e.g. `python3 -m http.server`) and open `index.html`. WebRTC and the service worker need `http(s)://`, not `file://`.
- **GitHub Pages:** push this folder as a repository, enable Pages. That's the whole deployment.

## Browser support
Best on Chromium (Chrome/Edge/Android Chrome): camera QR scanning, disk streaming (File System Access / OPFS), MSE streaming, wake lock and notification actions. Firefox/Safari work with paste-pairing and memory-bounded transfers.

## Legal
Terms, Privacy and Age Policy pages included. eWiShare is a tool only — the people hosting and sharing are responsible for their content.

## Honest limitations
- MP4/MKV files start after a private cache pass (WebM starts instantly).
- Background hosting lives as long as the browser keeps the page alive (wake lock helps; no OS-level background execution exists for PWAs).
- "Allow downloads" is app-level, not DRM (stated plainly in the Privacy page).
