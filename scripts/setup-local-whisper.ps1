# InterviewPilot - One-Time Resumable Free Local Whisper Model Downloader
# Downloads Systran/faster-whisper-tiny.en (~75 MB total) into data/whisper_models/tiny.en
# Supports automatic byte-range resume if interrupted on slow connections.

param(
    [string]$Model = "tiny.en",
    [string]$Python = "python"
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

Write-Host "`n[InterviewPilot] Caching free local faster-whisper model '$Model' (resumable HTTP Range)..." -ForegroundColor Cyan
& $Python -u tools\local_whisper_worker.py --model $Model --download
if ($LASTEXITCODE -ne 0) {
    Write-Host "[InterviewPilot] Local model cache incomplete or failed. You can re-run this script anytime - it resumes cleanly from where it stopped." -ForegroundColor Yellow
    exit $LASTEXITCODE
}
Write-Host "[InterviewPilot] Local Whisper '$Model' is 100% cached and ready for offline mode!`n" -ForegroundColor Green
