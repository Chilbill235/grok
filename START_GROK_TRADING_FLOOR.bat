@echo off
setlocal
title GROK-BOT 4-BOT SOLANA TRADING FLOOR (MAINNET)
cd /d "%~dp0"

echo ==========================================================
echo   GROK-BOT - 4 BOT SOLANA TRADING FLOOR
echo   LIVE MAINNET SIGNING - REAL FUNDS - REAL LOSSES
echo   The swarm boots DISARMED. Arm it from the web GUI.
echo ==========================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [FATAL] Node.js was not found.
  echo Install Node.js 20 or newer from https://nodejs.org and run this file again.
  pause
  exit /b 1
)

for /f "delims=" %%v in ('node -v') do set "NODEVER=%%v"
echo [OK] Node !NODEVER!

if not exist ".env" (
  echo [FATAL] .env is missing.
  echo Run: copy .env.example .env
  echo Then set RPC_URL and AUTOSIGN_KEYPAIR_PATH inside .env.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [BOOT] Installing dependencies, this runs once...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo [FATAL] npm install failed. Check your network and run again.
    pause
    exit /b 1
  )
)

echo [BOOT] Starting the command center on http://127.0.0.1:8765
start "" /b cmd /c "timeout /t 3 >nul & start "" http://127.0.0.1:8765"

call npm start
echo.
echo [STOP] The trading floor process ended. No signature can be produced after this point.
pause
