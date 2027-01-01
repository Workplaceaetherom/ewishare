# eWiShare

Encrypted, serverless film screenings, chat and file sharing. **Your device is the server** — no backend, no accounts, no uploads, no broker.

## What it does

- **Host a Film** — the host picks a video; guests **watch instantly in original quality** in a locked 16:9 player. Playback is served on demand: the service worker answers the player's byte-range requests from a private chunk cache and asks the host only for the ranges that are needed. **Downloads are off by default** and only appear when the host flips the per-film switch.
- **Share files of any size** — chunked, streamed straight to disk (File System Access API when available, otherwise private app storage). Nothing is held in memory.
- **Chat** — end-to-end encrypted, rendered as plain text (no HTML injection).
- **Hosting stays on until the host stops it** — a persistent background notification shows it is running and has a **Stop hosting** action. A dropped guest rejoins with one scan; the private cache and the playback position are kept.
- Installable PWA that works offline once loaded.

## How a session works (no signaling server)

1. Host taps **Be the Server**. The app creates a WebRTC offer and a fresh 256-bit key and shows them as a QR code (plus a copyable code).
2. Guest opens eWiShare, taps **Join a Session**, scans the QR (or pastes the code). The app creates the answer and shows a **reply QR**.
3. The host scans the reply (or pastes it). The direct, encrypted connection opens.

Each guest gets their own invite and key. The host can serve several guests; the invite refreshes automatically after each one connects.

## Deploy (GitHub Pages)

Upload the contents of this folder to a repository and enable Pages. Every path is relative, so it works at `https://<user>.github.io/<repo>/`. `.nojekyll` is included.

## Security

- AES-256-GCM on every control message and every file chunk. Keys are derived with HKDF from a per-invite random key that never leaves the two devices.
- Bulk chunks use a per-stream counter IV — a unique IV for every chunk of a 10 GB transfer.
- Messages are size-limited, type-checked and rate-limited; chat text is inserted with `textContent`.
- Download control is a host courtesy, not DRM: anyone with the invite can watch, and a determined guest can always capture their own screen.

## Browser support

| Feature | Chrome / Edge on Android & desktop | Safari / iOS |
| --- | --- | --- |
| Host, join, chat, watch films | yes | yes (16.4+) |
| Save files to a chosen folder | yes (File System Access) | saved in app storage first, then exported |
| Background hosting notification | yes | only when installed to the Home Screen (16.4+) |
| Camera QR scanning | yes (BarcodeDetector) | paste the code instead |

## Honest limits

- Without a signaling server, a connection that fully drops needs the guest to scan the host's invite again. Hosting itself keeps running (films, files and chat stay), and the rejoin takes one scan.
- Very large transfers need the tab to stay open on the host; mobile browsers may pause background pages.
- Chrome's IndexedDB stores the private film cache; use **Settings → Clear film cache** to free space.

## Terms, privacy, age policy

See `terms.html`, `privacy.html`, `age.html`. eWiShare is a platform only: it hosts nothing and is not responsible for what users transmit.

## Credits

QR generation: [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT).
