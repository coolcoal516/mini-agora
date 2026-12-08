@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title Mini-Agora (http://127.0.0.1:3443)

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found in PATH. Please install Node.js 24+.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Installing dependencies...
  call npm.cmd install
  if errorlevel 1 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
  )
)

set "PORT=3443"
set "URL=http://127.0.0.1:%PORT%"

netstat -ano | findstr /R /C:":%PORT% .*LISTENING" >nul 2>nul
if not errorlevel 1 (
  echo Mini-Agora is already running on %URL%, opening browser...
  start "" "%URL%"
  timeout /t 2 /nobreak >nul
  exit /b 0
)

echo ==================================================
echo   Mini-Agora starting on %URL%
echo   Close this window or press Ctrl+C to stop.
echo ==================================================

start "" /b cmd /c "timeout /t 2 /nobreak >nul & start http://127.0.0.1:%PORT%"
node src/server.mjs

echo.
echo Mini-Agora stopped.
pause
