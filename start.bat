@echo off
REM eWiShare - one command to make YOUR DEVICE the server.
REM Requirements: Node.js 18+ from https://nodejs.org
REM Double-click this file or run it from CMD.
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install it from https://nodejs.org then run this again.
  pause
  exit /b 1
)
node server.js --port 3000
pause
