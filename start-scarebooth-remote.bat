@echo off
setlocal EnableExtensions
title ScareBooth Server [Remote Admin Enabled] (keep this window open)
cd /d "%~dp0"

rem ---------------------------------------------------------------------------
rem  ScareBooth 1-Click Launcher (with Remote Admin + Cloudflare Tunnel)
rem   1. Reads your private PIN from data\admin-pin.txt (never uploaded to Git)
rem   2. Enables Token-Protected Remote /admin (SCAREBOOTH_ALLOW_REMOTE_ADMIN=1)
rem   3. Starts a Cloudflare Tunnel for port 8080 (if not already open)
rem   4. Starts ScareBooth and opens local /admin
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
  call :ensure_tunnel
  start "" "http://localhost:%PORT%/admin"
  timeout /t 5 >nul
  exit /b 0
)

call :ensure_tunnel

rem Open local /admin once the server is answering
start "" /min powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\launch-browsers.ps1" -Port %PORT%

node "%~dp0server\server.js"

echo.
echo   The ScareBooth server has stopped.
pause
exit /b 0

:ensure_tunnel
rem Find cloudflared.exe (tools\cloudflared.exe, Program Files, or PATH)
set "CF_EXE="
if exist "%~dp0tools\cloudflared.exe" set "CF_EXE=%~dp0tools\cloudflared.exe"
if "%CF_EXE%"=="" if exist "%ProgramFiles%\cloudflared\cloudflared.exe" set "CF_EXE=%ProgramFiles%\cloudflared\cloudflared.exe"
if "%CF_EXE%"=="" if exist "%ProgramFiles(x86)%\cloudflared\cloudflared.exe" set "CF_EXE=%ProgramFiles(x86)%\cloudflared\cloudflared.exe"
if "%CF_EXE%"=="" (
  for /f "delims=" %%c in ('where cloudflared 2^>nul') do if not defined CF_EXE set "CF_EXE=%%c"
)

if "%CF_EXE%"=="" (
  echo.
  echo   NOTE: cloudflared.exe was not found in tools\ or PATH.
  echo         Same-Wi-Fi Remote /admin will work; place cloudflared.exe in tools\ for internet access.
  exit /b 0
)

rem Skip opening a duplicate tunnel if one is already forwarding to 127.0.0.1:%PORT%
powershell -NoProfile -Command "$hit = Get-CimInstance Win32_Process -Filter \"Name='cloudflared.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*127.0.0.1:%PORT%*' -or $_.CommandLine -like '*localhost:%PORT%*' }; if ($hit) { exit 0 } else { exit 1 }" >nul 2>nul
if not errorlevel 1 (
  echo.
  echo   [Remote Tunnel] Existing cloudflared tunnel for port %PORT% is already running!
  exit /b 0
)

echo.
echo   [Remote Tunnel] Opening Cloudflare Tunnel window for Remote /admin...
start "ScareBooth Remote Admin Link (keep open)" cmd /k "echo. & echo   ============================================================================ & echo     SCAREBOOTH REMOTE ADMIN LINK ^(keep this window open^) & echo     Wait ~5 seconds for the https://....trycloudflare.com box below, & echo     then open that URL with /admin at the end on your phone: & echo. & echo       https://xxxx-xxxx-xxxx.trycloudflare.com/admin & echo   ============================================================================ & echo. & ""%CF_EXE%"" tunnel --url http://127.0.0.1:%PORT%"
exit /b 0
