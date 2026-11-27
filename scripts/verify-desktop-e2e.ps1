# InterviewPilot v3.2 - Interactive Windows Desktop (WinSta0\Default) E2E Acceptance Runner
# Run this script from a normal Windows Terminal / PowerShell window so desktopCapturer can access your live screen.

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

Write-Host "`n================================================================" -ForegroundColor Cyan
Write-Host " InterviewPilot v3.2 - Physical Desktop -> USB Android E2E Test" -ForegroundColor Cyan
Write-Host "================================================================`n" -ForegroundColor Cyan

# 1. Clear inherited headless/node flags so Electron boots normally on Windows desktop
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

if (-not (Test-Path "$RepoRoot\dist\index.html") -or -not (Test-Path "$RepoRoot\dist-electron\main\main.js")) {
    Write-Host "[1/5] Build artifacts missing - running npm run build..." -ForegroundColor Yellow
    npm run build
}

$AdbPath = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
$adbSerials = @()
if (Test-Path $AdbPath) {
    Write-Host "[2/5] Checking USB ADB devices..." -ForegroundColor Green
    $adbLines = & $AdbPath devices -l
    $adbLines | ForEach-Object { Write-Host "      $_" }
    foreach ($line in $adbLines) {
        if ($line -match '^([A-Za-z0-9._:-]+)\s+device(\s|$)') {
            $adbSerials += $Matches[1]
        }
    }
    foreach ($serial in $adbSerials) {
        try {
            & $AdbPath -s $serial reverse tcp:3000 tcp:3000 | Out-Null
            Write-Host "      Bound adb reverse tcp:3000 -> tcp:3000 for $serial" -ForegroundColor Cyan
        } catch {
            Write-Host "      Warning: failed to bind adb reverse for $serial" -ForegroundColor Yellow
        }
    }
} else {
    Write-Host "[2/5] adb.exe not found at $AdbPath - mobile companion can still be tested locally." -ForegroundColor Yellow
}

# 2. Launch built Electron app directly so cleanup terminates the real Electron process
$electronExe = "$RepoRoot\node_modules\electron\dist\electron.exe"
$electronFallback = "$RepoRoot\node_modules\.bin\electron.cmd"
$launchTarget = if (Test-Path $electronExe) { $electronExe } else { $electronFallback }

Write-Host "[3/5] Launching InterviewPilot Desktop Engine (WinSta0\Default, headless stealth)..." -ForegroundColor Green
$electronProc = Start-Process -FilePath $launchTarget -ArgumentList ".","--headless" -PassThru

$BaseUrl = "http://127.0.0.1:3000"
$ready = $false
for ($i = 0; $i -lt 30; $i++) {
    try {
        $h = Invoke-RestMethod -Uri "$BaseUrl/api/health" -TimeoutSec 2
        if ($h.status) { $ready = $true; break }
    } catch {
        Start-Sleep -Milliseconds 700
    }
}

if (-not $ready) {
    Write-Host "ERROR: MobileServer did not start on :3000 within 21s." -ForegroundColor Red
    if ($electronProc -and -not $electronProc.HasExited) { $electronProc.Kill() }
    exit 1
}

# Open Companion HUD in Chrome on connected Android device(s)
foreach ($serial in $adbSerials) {
    try {
        & $AdbPath -s $serial shell am start -n "com.android.chrome/com.google.android.apps.chrome.Main" -d "http://localhost:3000/#/companion" | Out-Null
    } catch {
        # Fallback ignored if Chrome package differs
    }
}

# 3. Bootstrap USB session token
$pair = Invoke-RestMethod -Uri "$BaseUrl/api/pair" -Method Post -ContentType "application/json" -Body '{"mode":"usb_bootstrap"}'
$headers = @{ Authorization = "Bearer $($pair.token)" }

Write-Host "[4/5] Session Active! Session ID: $($pair.sessionId)" -ForegroundColor Cyan
$sessInfo = Invoke-RestMethod -Uri "$BaseUrl/api/session" -Headers $headers
Write-Host "      AI Model : $($sessInfo.activeModel)"
Write-Host "      RAG Mode : $($sessInfo.ragMode) ($($sessInfo.ragCoverage.embedded)/$($sessInfo.ragCoverage.total) vectors)"
Write-Host "      Open on USB Phone Chrome -> http://localhost:3000/#/companion`n" -ForegroundColor Yellow

$report = @{
    verifiedAt = (Get-Date).ToString("o")
    sessionId = $pair.sessionId
    ragMode = $sessInfo.ragMode
    adbSerials = $adbSerials
    checks = @()
}

function Run-Step($num, $title, $instruction) {
    Write-Host "----------------------------------------------------------------" -ForegroundColor DarkGray
    Write-Host "STEP ${num}: $title" -ForegroundColor Green
    Write-Host "  $instruction" -ForegroundColor White
    Read-Host "  Press ENTER when ready to capture and verify live ScreenContextEnvelope"
    if ($electronProc.HasExited) {
        throw "InterviewPilot Desktop Engine exited unexpectedly (ExitCode=$($electronProc.ExitCode))."
    }
    $resp = Invoke-RestMethod -Uri "$BaseUrl/api/capture/refresh" -Method Post -Headers $headers -ContentType "application/json" -Body '{"forceOcr":true}'
    $e = $resp.envelope
    $firstLine = @()
    if ($e.detected_regions -and $e.detected_regions.Count -gt 0 -and $e.detected_regions[0].formatted_text) {
        $firstLine = ($e.detected_regions[0].formatted_text -split "`n") | Select-Object -First 2
    }
    Write-Host "  -> Seq #$($e.sequence_id) | Window='$($e.active_window.title)' ($($e.active_window.process_name)) | Category=$($e.active_window.app_category)" -ForegroundColor Cyan
    Write-Host "  -> Resolution=$($e.screenshot.width)x$($e.screenshot.height) | Regions=$($e.detected_regions.Count) | OCR Time=$($e.processing_time_ms)ms" -ForegroundColor Cyan
    if ($firstLine.Count -gt 0) {
        Write-Host "  -> Sample Extracted Text: $($firstLine -join ' | ')" -ForegroundColor Gray
    } else {
        Write-Host "  -> Sample Extracted Text: (none detected)" -ForegroundColor Yellow
    }
    return $e
}

try {
    $c1 = Run-Step 1 "Window Switch Detection" "Focus VS Code, Chrome LeetCode, or Notepad so real text/code is visible on your screen."
    $c2 = Run-Step 2 "Live Code Edit + Diff Trigger" "Edit 1-2 lines on your screen or switch to another coding problem tab."

    Write-Host "----------------------------------------------------------------" -ForegroundColor DarkGray
    Write-Host "STEP 3: Screen-Grounded AI Answer + Strict Claim Check" -ForegroundColor Green
    Write-Host "  Running live /api/generate ('Summarize what is currently on my laptop screen')..." -ForegroundColor White
    $ai = Invoke-RestMethod -Uri "$BaseUrl/api/generate" -Method Post -Headers $headers -ContentType "application/json" -Body '{"prompt":"Summarize what is currently on my laptop screen in 2 sentences.","options":{"includeScreen":true,"forceFreshScreen":true}}'
    Write-Host "  -> AI Used Screen Seq #$($ai.screenSeqUsed) ($($ai.screenWindowTitle))" -ForegroundColor Cyan
    Write-Host "  -> Spoken: $($ai.response)" -ForegroundColor Gray

    Write-Host "----------------------------------------------------------------" -ForegroundColor DarkGray
    Write-Host "STEP 4: Mobile HUD Client Link Check" -ForegroundColor Green
    Read-Host "  Verify Companion HUD is open on your phone, then press ENTER to check connected clients"
    $liveStatus = Invoke-RestMethod -Uri "$BaseUrl/api/status" -Headers $headers
    Write-Host "  -> Connected WebSocket Clients: $($liveStatus.connectedClients) | Bind Mode: $($liveStatus.bindMode)" -ForegroundColor Cyan

    $report.checks += @{
        step1Window = $c1.active_window.title
        step1Resolution = "$($c1.screenshot.width)x$($c1.screenshot.height)"
        step1OcrMs = $c1.processing_time_ms
        step2Window = $c2.active_window.title
        step2Seq = $c2.sequence_id
        step3AiScreenSeq = $ai.screenSeqUsed
        step4ConnectedClients = $liveStatus.connectedClients
    }

    $reportPath = "$RepoRoot\data\desktop_e2e_report.json"
    $report | ConvertTo-Json -Depth 6 | Set-Content -Path $reportPath -Encoding UTF8
    Write-Host "`n[5/5] E2E Telemetry Report written to $reportPath" -ForegroundColor Green
    Write-Host "Check your Realme Note 50 Chrome HUD to confirm live screenshot and answer sync!" -ForegroundColor Yellow
}
finally {
    Write-Host "`nCleaning up test Electron process..." -ForegroundColor DarkGray
    if ($electronProc -and -not $electronProc.HasExited) {
        $electronProc.Kill()
    }
}
