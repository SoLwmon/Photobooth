@echo off
setlocal EnableExtensions
title ScareBooth Server [Remote Admin Enabled] (keep this window open)
cd /d "%~dp0"

rem ---------------------------------------------------------------------------
rem  ScareBooth 1-Click Launcher (with Remote Admin + Built-In Internet Link)
rem   1. Reads your private PIN from data\admin-pin.txt (never uploaded to Git)
rem   2. Enables Token-Protected Remote /admin (SCAREBOOTH_ALLOW_REMOTE_ADMIN=1)
rem   3. Starts the built-in Cloudflare Remote Admin link automatically inside
rem      ScareBooth (prints the /admin link right in THIS window AND on /admin!)
rem
rem  To change your PIN anytime: edit data\admin-pin.txt in Notepad.
rem ---------------------------------------------------------------------------

if "%PORT%"=="" set PORT=8080
set "PIN_FILE=%~dp0data\admin-pin.txt"

if not exist "%~dp0data" mkdir "%~dp0data"

rem Load PIN from data\admin-pin.txt if SCAREBOOTH_ADMIN_PIN is not already set
if "%SCAREBOOTH_ADMIN_PIN%"=="" if exist "%PIN_FILE%" (
  for /f "usebackq tokens=* delims= " %%p in ("%PIN_FILE%") do (
    if not "%%p"=="" set "SCAREBOOTH_ADMIN_PIN=%%p"
  )
)

rem First-time setup on a new PC if data\admin-pin.txt doesn't exist yet
if "%SCAREBOOTH_ADMIN_PIN%"=="" (
  echo.
  set /p "SCAREBOOTH_ADMIN_PIN=  Enter a PIN/password to protect Remote /admin (saved to data\admin-pin.txt): "
)
if "%SCAREBOOTH_ADMIN_PIN%"=="" (
  echo.
  echo   ERROR: A PIN is required to enable Remote /admin safely.
  pause
  exit /b 1
)
if not exist "%PIN_FILE%" (
  >"%PIN_FILE%" echo %SCAREBOOTH_ADMIN_PIN%
)

set "SCAREBOOTH_ALLOW_REMOTE_ADMIN=1"
set "SCAREBOOTH_REMOTE_ADMIN_TUNNEL=1"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   ERROR: Node.js is not installed.
  echo   Install the LTS version from https://nodejs.org, then run this file again.
  echo.
  pause
  exit /b 1
)

rem Check if ScareBooth is already running on %PORT%
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 http://127.0.0.1:%PORT%/api/status; $j = $r.Content | ConvertFrom-Json; if ($j.remoteAdminEnabled) { exit 10 } else { exit 11 } } catch { exit 0 }" >nul 2>nul
if errorlevel 11 (
  echo.
  echo   ======================================================================
  echo   WARNING: ScareBooth is already open in another window WITHOUT Remote
  echo            Admin enabled!
  echo.
  echo   Please close your existing "ScareBooth server" window first,
  echo   then double-click start-scarebooth-remote.bat again.
  echo   ======================================================================
  echo.
  pause
  exit /b 1
)
if errorlevel 10 (
  echo.
  echo   ScareBooth is already running with Remote Admin enabled!
  if exist "%~dp0data\remote-admin-url.txt" (
    echo.
    echo   Your Remote Admin Link:
    type "%~dp0data\remote-admin-url.txt"
  )
  start "" "http://localhost:%PORT%/admin"
  timeout /t 5 >nul
  exit /b 0
)

rem Open local /admin once the server is answering
start "" /min powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\launch-browsers.ps1" -Port %PORT%

node "%~dp0server\server.js"

echo.
echo   The ScareBooth server has stopped.
pause
exit /b 0
