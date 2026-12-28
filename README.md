# eWiShare

Encrypted peer-to-peer messaging + file sharing PWA. No accounts, no backend, no server, no storage.

## Run it — pick one
- **Just open it:** unzip, double-click `index.html`. Works offline.
- **GitHub Pages / Netlify / Cloudflare Pages / any static host:** upload ALL files as-is. Nothing to build.
- Install as an app from the browser menu (PWA).

## How connections work — no server.js, ever
1. Tap **Host room**. Your device IS the server now.
2. Copy the **invite code** (or link) — send it to your friend over any channel.
3. Friend pastes it under **Join**, copies the **reply code** back to you, you paste it — linked. Direct device-to-device (WebRTC).
4. Host relays between guests (add more people with *Add another person*).
5. Everything is AES-256-GCM encrypted; files travel in encrypted 16 KB chunks and never touch any server.

## Notes
- Standard public STUN is used to open direct paths through routers (connectivity only; stores nothing).
- If you add a TURN/Cloudflare relay later, plug it into `js/net.js` → `ICE`.
- Legal: `terms.html` · `privacy.html` · `age.html` — platform only; users are fully responsible for their content.
- Before publishing, replace the `[CONTACT EMAIL]` placeholder in the three legal pages.
