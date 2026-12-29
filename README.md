# eWiShare

Encrypted peer-to-peer messenger + file/film sharing. No backend — any device can be the server.

## Use it (2 minutes)

1. **Host:** open the app → tap **Be the Server** → your device is now hosting.
2. Send the **invite code** to the other device (Share / QR / copy).
3. **Guest:** pastes it → taps **Join** → sends the **answer code** back → host taps **Link device**. Linked.
4. Chat, send files, host films — everything goes device-to-device, AES-256-GCM encrypted.

Optional **lock phrase**: set one while hosting and only people who know it can decrypt — the invite code alone is then useless to an eavesdropper.

## Big files (10 GB+)

- Films transfer as 64 KiB encrypted chunks with backpressure and live speed/ETA.
- On Chrome/Edge (desktop & Android): tap **Save to disk** on an incoming transfer — bytes stream straight to the file on disk as they arrive, so size is unlimited.
- Live **Preview** unlocks after the first 4 MB of a video while it keeps transferring.
- Full **integrity check** at the end (size + per-chunk GCM tags). Wrong byte = transfer stops.

## Reliability

- **Peer-left detection**: 2.5 s heartbeat — if a device leaves or dies, you get a toast, a chat system line and an auto-refreshed invite to reconnect.
- **Live latency + path** (LAN / Internet / Relayed) per linked device.
- Codes survive messengers: pasted with line breaks or spaces, they still parse.

## Deploy (GitHub Pages)

Push these files to a repo → Settings → Pages → Branch: main → Save. The app is live at `https://<user>.github.io/<repo>/`. It is a PWA: visitors can install it and use it offline.

## Files

`index.html` app · `css/styles.css` glass UI · `js/crypto.js` AES-GCM + lock-phrase derivation · `js/codec.js` invite codes · `js/peer.js` P2P transfer engine · `js/app.js` logic · `terms.html` / `privacy.html` / `age.html` legal · `manifest.json` + `sw.js` PWA · `icons/`

## Testing

Open `index.html?selftest=1` — runs real WebRTC loopback tests (handshake, chat, 5 MB encrypted transfer, cancel, UI checks) in the browser and prints PASS/FAIL lines.

Legal: eWiShare is software, not a service. All content and actions are the full responsibility of its users.
