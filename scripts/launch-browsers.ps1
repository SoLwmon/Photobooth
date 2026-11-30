param([int]$Port = 8080)
# Waits for the ScareBooth server, then opens:
#   - the operator console in the default browser
#   - (only if SCAREBOOTH_AUTO_DISPLAY=1) the booth display in a full-screen kiosk window
$ErrorActionPreference = 'SilentlyContinue'
$base = "http://localhost:$Port"
$check = "http://127.0.0.1:$Port"

# 1) wait for the server (up to 60 s)
$up = $false
for ($i = 0; $i -lt 120; $i++) {
  try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 "$check/api/state" | Out-Null; $up = $true; break } catch { Start-Sleep -Milliseconds 500 }
}
if (-not $up) {
  Add-Type -AssemblyName PresentationFramework
  [System.Windows.MessageBox]::Show("The ScareBooth server didn't answer on port $Port. Look at the black ScareBooth server window for the error. If it says the port is already in use, ScareBooth is already running: close every ScareBooth window (and any 'node' in Task Manager), then start it once.", "ScareBooth") | Out-Null
  exit 1
}

# Only the operator console opens. The booth display is NOT opened automatically any more:
# open http://localhost:<port>/display yourself (e.g. in Brave on the TV, F11 for full screen).
# To have ScareBooth open the full-screen kiosk display again, set SCAREBOOTH_AUTO_DISPLAY=1 in start-scarebooth.bat.
if ($env:SCAREBOOTH_AUTO_DISPLAY -ne '1') { Start-Process "$base/admin"; exit 0 }

# A display window is already connected (ScareBooth was started twice): just open the console.
try {
  $st = Invoke-RestMethod -UseBasicParsing -TimeoutSec 3 "$check/api/status"
  if ($st.clients.display -gt 0) { Start-Process "$base/admin"; exit 0 }
} catch {}

# 2) find a Chromium browser
$chrome = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
$edge = @(
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

$pref = "$env:SCAREBOOTH_BROWSER".ToLower()
$browser = $null; $isEdge = $false
if ($pref -eq 'edge' -and $edge) { $browser = $edge; $isEdge = $true }
elseif ($chrome) { $browser = $chrome }
elseif ($edge) { $browser = $edge; $isEdge = $true }

if (-not $browser) {
  Start-Process "$base/display"
  Start-Process "$base/admin"
  exit 0
}

# A dedicated browser profile so kiosk flags always apply (even if the browser is already open).
$profileDir = Join-Path $env:LOCALAPPDATA "ScareBooth\display-profile"
New-Item -ItemType Directory -Force -Path $profileDir | Out-Null

$flags = @(
  "--user-data-dir=`"$profileDir`"",
  "--no-first-run", "--no-default-browser-check",
  "--autoplay-policy=no-user-gesture-required",   # scare sound plays without a click
  "--use-fake-ui-for-media-stream",                # auto-approve the webcam permission prompt
  "--kiosk-printing",                              # print straight to the default printer, no dialog
  "--disable-features=Translate,TranslateUI",
  "--disable-session-crashed-bubble", "--noerrdialogs", "--disable-infobars",
  "--overscroll-history-navigation=0", "--disable-pinch"
)
if ($env:SCAREBOOTH_DISPLAY_POS) { $flags += "--window-position=$($env:SCAREBOOTH_DISPLAY_POS)" }
if ($env:SCAREBOOTH_NO_KIOSK -eq '1') {
  $flags += "--new-window"; $flags += "--app=$base/display"
} else {
  $flags += "--kiosk"
  if ($isEdge) { $flags += "--edge-kiosk-type=fullscreen" }
  $flags += "$base/display"
}
Start-Process -FilePath $browser -ArgumentList $flags

Start-Sleep -Seconds 2
Start-Process "$base/admin"
