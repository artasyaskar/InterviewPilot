# InterviewPilot - Persistent Stealth Companion Engine Launcher
# Starts headless laptop intelligence (screen + WASAPI loopback + USB ADB reverse) without visible UI on laptop.
# Keep this window open while using your Mobile Companion on your phone. Press Ctrl+C to stop cleanly.

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

Write-Host "`n================================================================" -ForegroundColor Cyan
Write-Host " InterviewPilot - Persistent USB Mobile Companion Engine" -ForegroundColor Cyan
Write-Host "================================================================`n" -ForegroundColor Cyan

# Clear any inherited headless/node flags so Electron runs normally on WinSta0\Default
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

if (-not (Test-Path "$RepoRoot\dist\index.html") -or -not (Test-Path "$RepoRoot\dist-electron\main\main.js")) {
    Write-Host "[1/4] Build artifacts missing - running npm run build..." -ForegroundColor Yellow
    npm run build
} else {
    Write-Host "[1/4] Using existing production build (dist + dist-electron)." -ForegroundColor Green
}

$AdbPath = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
if (-not (Test-Path $AdbPath)) {
    $AdbPath = "adb"
}

$adbSerials = @()
$prevEap = $ErrorActionPreference
try {
    Write-Host "[2/4] Binding USB ADB reverse on connected Android device(s)..." -ForegroundColor Green
    $ErrorActionPreference = 'Continue'
    & $AdbPath start-server 2>&1 | Out-Null
    $adbLines = & $AdbPath devices -l 2>$null
    foreach ($line in $adbLines) {
        if ($line -match '^([A-Za-z0-9._:-]+)\s+device(\s|$)') {
            $adbSerials += $Matches[1]
        }
    }
    foreach ($serial in $adbSerials) {
        try {
            & $AdbPath -s $serial reverse tcp:3000 tcp:3000 2>$null | Out-Null
            Write-Host "      Bound adb reverse tcp:3000 -> tcp:3000 for $serial" -ForegroundColor Cyan
        } catch {
            Write-Host "      Warning: failed to bind adb reverse for $serial" -ForegroundColor Yellow
        }
    }
    if ($adbSerials.Count -eq 0) {
        Write-Host "      No authorized Android USB device detected yet (watchdog will keep polling)." -ForegroundColor Yellow
    }
} catch {
    Write-Host "      adb.exe unavailable - USB watchdog skipped." -ForegroundColor Yellow
} finally {
    $ErrorActionPreference = $prevEap
}

$electronExe = "$RepoRoot\node_modules\electron\dist\electron.exe"
$electronFallback = "$RepoRoot\node_modules\.bin\electron.cmd"
$launchTarget = if (Test-Path $electronExe) { $electronExe } else { $electronFallback }

Write-Host "[3/4] Starting Headless Companion Engine on 127.0.0.1:3000..." -ForegroundColor Green
$electronProc = Start-Process -FilePath $launchTarget -ArgumentList ".","--headless" -NoNewWindow -PassThru

try {
    $BaseUrl = "http://127.0.0.1:3000"
    $ready = $false
    for ($i = 0; $i -lt 35; $i++) {
        if ($electronProc.HasExited) {
            throw "Electron engine exited unexpectedly (ExitCode=$($electronProc.ExitCode))."
        }
        try {
            $h = Invoke-RestMethod -Uri "$BaseUrl/api/health" -TimeoutSec 2
            if ($h.status) { $ready = $true; break }
        } catch {
            Start-Sleep -Milliseconds 700
        }
    }

    if (-not $ready) {
        throw "MobileServer did not respond on :3000 within 25s."
    }

    $ErrorActionPreference = 'Continue'
    foreach ($serial in $adbSerials) {
        try {
            & $AdbPath -s $serial shell am start -n "com.android.chrome/com.google.android.apps.chrome.Main" -d "http://localhost:3000/#/companion" 2>$null | Out-Null
        } catch {
            # Ignore if Chrome activity differs
        }
    }
    $ErrorActionPreference = 'Stop'

    $pair = Invoke-RestMethod -Uri "$BaseUrl/api/pair" -Method Post -ContentType "application/json" -Body '{"mode":"usb_bootstrap"}'
    $headers = @{ Authorization = "Bearer $($pair.token)" }
    $sessInfo = Invoke-RestMethod -Uri "$BaseUrl/api/session" -Headers $headers

    Write-Host "`n[4/4] Companion Engine LIVE!" -ForegroundColor Cyan
    Write-Host "      Session ID : $($pair.sessionId)"
    Write-Host "      AI Model   : $($sessInfo.activeModel)"
    if ($sessInfo.asrMode) {
        Write-Host "      ASR Engine : $($sessInfo.asrMode)"
    }
    Write-Host "      RAG Mode   : $($sessInfo.ragMode) ($($sessInfo.ragCoverage.embedded)/$($sessInfo.ragCoverage.total) vectors)"
    $lb = $sessInfo.audioLoopback
    if ($lb -and $lb.active) {
        Write-Host "      Channel A  : ACTIVE ($($lb.backend)) -> $($lb.deviceName)" -ForegroundColor Green
    } else {
        $lbErr = if ($lb -and $lb.lastError) { $lb.lastError } else { "Initializing or unavailable (strict no-mic-fallback)" }
        Write-Host "      Channel A  : INACTIVE -> $lbErr" -ForegroundColor Yellow
    }
    Write-Host "      Phone URL  : http://localhost:3000/#/companion" -ForegroundColor Yellow
    Write-Host "`nEngine stays running in stealth mode. Press Ctrl+C in this window to stop.`n" -ForegroundColor DarkGray

    Wait-Process -Id $electronProc.Id
}
finally {
    Write-Host "`nStopping InterviewPilot Companion Engine..." -ForegroundColor DarkGray
    if ($electronProc -and -not $electronProc.HasExited) {
        $ErrorActionPreference = 'Continue'
        & taskkill /PID $electronProc.Id /T /F 2>$null | Out-Null
        if (-not $electronProc.HasExited) {
            $electronProc.Kill()
        }
    }
}
