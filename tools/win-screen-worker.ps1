# InterviewPilot — Persistent Windows Native Screen, UIA & WinRT OCR Worker
# Runs as a single long-lived process communicating over UTF-8 JSON-lines (stdin/stdout).
# Requires zero external SDKs (uses built-in Windows 10/11 WinRT OCR, UIAutomation, and System.Drawing).

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Runtime.WindowsRuntime

Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class Win32WindowProbe {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
"@

# Load WinRT OCR types once
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.Streams.DataWriter, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await-WinRT($WinRtTask, $ResultType) {
    $netTask = $asTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
}

$ocrEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $ocrEngine) {
    $enLang = New-Object Windows.Globalization.Language("en-US")
    if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($enLang)) {
        $ocrEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($enLang)
    }
}

function Get-ActiveWindowInfo([bool]$includeUia) {
    $hwnd = [Win32WindowProbe]::GetForegroundWindow()
    $hwndStr = "0x" + $hwnd.ToInt64().ToString("X")
    $sb = New-Object System.Text.StringBuilder 512
    [void][Win32WindowProbe]::GetWindowText($hwnd, $sb, 512)
    $title = $sb.ToString()

    $pidOut = [uint32]0
    [void][Win32WindowProbe]::GetWindowThreadProcessId($hwnd, [ref]$pidOut)
    $procName = "unknown"
    if ($pidOut -gt 0) {
        try {
            $p = Get-Process -Id $pidOut -ErrorAction Stop
            $procName = $p.ProcessName
        } catch { }
    }

    $uiaText = ""
    if ($includeUia -and $hwnd -ne [IntPtr]::Zero) {
        try {
            $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
            if ($null -ne $focused) {
                $parts = New-Object System.Collections.Generic.List[string]
                $nameProp = $focused.Current.Name
                if ($nameProp) { $parts.Add($nameProp) }

                $valPat = $null
                if ($focused.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valPat)) {
                    $valStr = $valPat.Current.Value
                    if ($valStr) { $parts.Add($valStr) }
                }

                $txtPat = $null
                if ($focused.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$txtPat)) {
                    $docText = $txtPat.DocumentRange.GetText(2500)
                    if ($docText) { $parts.Add($docText) }
                }

                $joined = ($parts -join "`n").Trim()
                if ($joined.Length -gt 2500) {
                    $joined = $joined.Substring(0, 2500)
                }
                $uiaText = $joined
            }
        } catch { }
    }

    return @{
        ok = $true
        hwnd = $hwndStr
        process_name = $procName
        title = $title
        uia_text = $uiaText
    }
}

function Invoke-WinRtOcr([string]$pngBase64) {
    if ($null -eq $ocrEngine) {
        return @{ ok = $false; error = "Windows.Media.Ocr engine unavailable on this system." }
    }

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $bytes = [Convert]::FromBase64String($pngBase64)

    $memStream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    $writer = New-Object Windows.Storage.Streams.DataWriter($memStream.GetOutputStreamAt(0))
    $writer.WriteBytes($bytes)
    $null = Await-WinRT ($writer.StoreAsync()) ([uint32])
    $writer.DetachStream() | Out-Null
    $writer.Dispose()
    $memStream.Seek(0)

    $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($memStream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $res = Await-WinRT ($ocrEngine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])

    $linesOut = @()
    foreach ($line in @($res.Lines)) {
        $words = @($line.Words)
        if ($words.Length -eq 0) { continue }
        $first = $words[0].BoundingRect
        $last = $words[$words.Length - 1].BoundingRect
        $wordsOut = @()
        foreach ($w in $words) {
            $r = $w.BoundingRect
            $wordsOut += @{
                text = $w.Text
                x = [Math]::Round([double]$r.X, 1)
                y = [Math]::Round([double]$r.Y, 1)
                w = [Math]::Round([double]$r.Width, 1)
                h = [Math]::Round([double]$r.Height, 1)
            }
        }
        $linesOut += @{
            text = $line.Text
            x = [Math]::Round([double]$first.X, 1)
            y = [Math]::Round([double]$first.Y, 1)
            w = [Math]::Round([double](($last.X + $last.Width) - $first.X), 1)
            h = [Math]::Round([double]$first.Height, 1)
            words = $wordsOut
        }
    }

    $bitmap.Dispose()
    $memStream.Dispose()
    $sw.Stop()

    return @{
        ok = $true
        elapsed_ms = $sw.ElapsedMilliseconds
        language = $ocrEngine.RecognizerLanguage.LanguageTag
        lines = $linesOut
    }
}

# Signal ready
@{
    ready = $true
    ocrAvailable = ($null -ne $ocrEngine)
    ocrLang = if ($ocrEngine) { $ocrEngine.RecognizerLanguage.LanguageTag } else { "" }
} | ConvertTo-Json -Compress

# Command loop
while ($null -ne ($rawLine = [Console]::In.ReadLine())) {
    $trimmed = $rawLine.Trim()
    if (-not $trimmed) { continue }

    $reqId = $null
    try {
        $req = $trimmed | ConvertFrom-Json
        $reqId = $req.id
        $cmd = $req.cmd

        if ($cmd -eq "ping") {
            @{ id = $reqId; ok = $true; ocrAvailable = ($null -ne $ocrEngine) } | ConvertTo-Json -Compress
        }
        elseif ($cmd -eq "active_window") {
            $incUia = [bool]($req.include_uia)
            $res = Get-ActiveWindowInfo $incUia
            $res["id"] = $reqId
            $res | ConvertTo-Json -Depth 4 -Compress
        }
        elseif ($cmd -eq "ocr") {
            $res = Invoke-WinRtOcr ([string]$req.png_base64)
            $res["id"] = $reqId
            $res | ConvertTo-Json -Depth 6 -Compress
        }
        else {
            @{ id = $reqId; ok = $false; error = "Unknown command: $cmd" } | ConvertTo-Json -Compress
        }
    }
    catch {
        @{ id = $reqId; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
    }
}
