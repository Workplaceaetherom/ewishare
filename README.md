# eWiShare

Encrypted peer-to-peer messenger + file sharing. No backend — any device can be the server.

## Use it (2 minutes)

1. **Host:** open the app → tap **Be the Server** → your device is now hosting.
2. Send the **invite code** to the other device (Share / QR / copy).
3. **Guest:** pastes it → taps **Join** → sends the **answer code** back → host taps **Link device**. Linked.
4. Chat, send files, play films — everything goes device-to-device, AES-256-GCM encrypted.

Same Wi-Fi/LAN: always works, no STUN needed. Across the internet: public STUN is used for connection setup only (metadata only, never content). Works on Android Chrome, desktop Chrome/Edge/Firefox, iOS 16.4+ Safari.

## Deploy (GitHub Pages)

Push these files to a repo → Settings → Pages → Branch: main → Save. The app is live at `https://<user>.github.io/<repo>/`. It is a PWA: visitors can install it and use it offline.

## Files

`index.html` app · `css/styles.css` glass UI · `js/crypto.js` AES-GCM · `js/codec.js` invite codes · `js/peer.js` P2P protocol · `js/app.js` logic · `terms.html` / `privacy.html` / `age.html` legal · `manifest.json` + `sw.js` PWA · `icons/`

## Testing

Open `index.html?selftest=1` — runs real WebRTC loopback tests (handshake, chat, 2 MB encrypted file transfer, UI checks) in the browser and prints PASS/FAIL lines.

Legal: eWiShare is software, not a service. All content and actions are the full responsibility of its users.
