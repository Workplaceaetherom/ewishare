#!/bin/sh
# eWiShare — one command to make YOUR DEVICE the server.
# Requirements: Node.js 18+ (nodejs.org). Then run this file:
#   sh start.sh            (macOS/Linux terminal)
#   or double-click it in some file managers.
node server.js --port "${PORT:-3000}"
