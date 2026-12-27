# Ewishare — complete site

Every file of Ewishare is in this ZIP. Copy all of them into your GitHub
repository and the site runs. Nothing is a placeholder.

## Files

- index.html — every page: Rooms, Send Files, Host Film,
  People & Blocked, Help
- styles.css — the glassy dark styling
- app.js — all page logic (rooms, uploads with progress, film player,
  download toggle, member lists, remove / block / unblock)
- server.js — the real backend: rooms with join codes and optional
  passwords, sending files between people, film streaming with seeking,
  download toggle enforced on the server, host-only member list,
  blocking. Only Node built-ins — no install step.
- package.json — start script for Node hosts (npm start)
- .gitignore — keeps uploaded files and room data out of GitHub
- .nojekyll — tells GitHub Pages to serve the files as-is
- README.md — this file

## Upload to GitHub (simple)

GitHub does not run a ZIP file, so unzip first:

1. Unzip ewishare-github.zip.
2. On GitHub, create a new repository (for example: ewishare).
3. In the repo: Add file -> Upload files, and upload EVERY file that
   was inside the ZIP (not the folder itself).
4. Commit changes.
5. Settings -> Pages -> Branch: main, folder: / (root) -> Save.
6. GitHub shows your live link, like
   https://your-name.github.io/ewishare/

That link runs the site in local mode: rooms, files and films work on
your own device. GitHub Pages only serves files — it never runs a
backend, so other people cannot join your room from their devices
through GitHub Pages. That is a GitHub limit, not a missing file.

## Full version: other people join from anywhere

Deploy the same GitHub repo to any Node host — Render, Railway,
Fly.io, or your own computer / VPS:

- Render: New -> Web Service -> connect the repo ->
  Build command: (leave empty) -> Start command: npm start
- Your own machine: install Node 18+, then run:  node server.js
  and open http://localhost:3000

Then the site runs in server mode: create a room, give people the join
code (and password if you set one), and they enter from any phone,
computer or country. Files and films are stored on the server, so
hosting keeps working even if 100s of people join — your device is not
the server. Uploaded files and room data live in a data folder next to
server.js; on a host, attach a persistent disk for that folder or
uploads are lost when the host restarts the app.

## Rules built in

- Downloads are OFF by default: no download button for anyone, and the
  server refuses download requests. Films can still be watched.
  The host turns downloads on in the room bar.
- Only the host sees who joined. Remove = out, but the code still
  works. Block = the code stops working until unblocked.
- Room passwords are optional and stored only as salted scrypt hashes.
- Deleting a file removes it from the room immediately, for everyone.
