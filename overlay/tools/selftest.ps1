# Self-test: launch overlay_dev.exe, push a realistic lyrics payload, capture frames.
# ASCII only -- Windows PowerShell 5.1 reads .ps1 as ANSI and mangles non-ASCII.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\selftest.ps1
param(
  [int]$Frames = 8,
  [int]$IntervalMs = 260,
  [int]$SettleMs = 900,
  # Build a dev copy under a different name when an already-running overlay.exe
  # holds a lock on the canonical file (Windows locks the running image).
  [string]$Exe = 'overlay_dev.exe'
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class Native {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string win);

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }

  // Match by class name, not by pid: the process owns two top-level windows now (the
  // native toolbar strip and the lyric window), and the toolbar is the one that tends to
  // come back first -- enumerating by pid captured 1040x36 of empty bar for every frame.
  // The lyric window is the one that runs WebView2 and is worth photographing.
  public static IntPtr LyricWindow() { return FindWindow("SkylineLyricOverlay", null); }
}
'@
[Native]::SetProcessDPIAware() | Out-Null

$bin    = 'E:\Re-BetterNCM\skyline-lyric\overlay\bin'
$data   = 'C:\betterncm\skyline-overlay'
$port   = Join-Path $data 'port.json'
$outDir = Join-Path $bin 'selftest'

if (Test-Path $outDir) { [IO.Directory]::Delete($outDir, $true) }
[IO.Directory]::CreateDirectory($outDir) | Out-Null
if (Test-Path $port) { [IO.File]::Delete($port) }

$logPath = Join-Path $data 'overlay.log'

# The host keeps the log open, and it does not share for plain reads: File.ReadAllText
# (FileShare.Read) throws "being used by another process" while Get-Content works.
# Ask for ReadWrite sharing explicitly.
function ReadLogText {
  if (-not (Test-Path $logPath)) { return '' }
  $fs = [IO.File]::Open($logPath, [IO.FileMode]::Open, [IO.FileAccess]::Read,
                        [IO.FileShare]::ReadWrite)
  try {
    $sr = New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)
    return $sr.ReadToEnd()
  } finally { $fs.Dispose() }
}

Write-Host ("[1] launching {0}" -f $Exe)
# Note the log length first: the log is appended to across runs, so a readiness line left
# over from a previous run would otherwise match instantly.
$logStart = (ReadLogText).Length
$proc = Start-Process -FilePath (Join-Path $bin $Exe) -PassThru

try {
  Write-Host '[2] waiting for port.json'
  for ($i = 0; $i -lt 150 -and -not (Test-Path $port); $i++) { Start-Sleep -Milliseconds 200 }
  if (-not (Test-Path $port)) { throw 'port.json never appeared - host failed to start' }

  $meta = Get-Content $port -Raw | ConvertFrom-Json
  Write-Host ("    port={0} pid={1}" -f $meta.port, $meta.pid)

  # Wait for the page to report ready before pushing. WebView2 needs a couple of seconds
  # to navigate; a push that arrives first is dropped, because at that point there is no
  # page to post to yet. (The host caches the payload and re-sends it on ready, so the
  # drop is harmless in production -- but the frames below would be of an empty window.)
  # Pattern built from code points: Windows PowerShell 5.1 reads this file as ANSI.
  $pReady = [string]([char]0x9875 + [char]0x9762 + [char]0x5C31 + [char]0x7EEA)  # ye-mian-jiu-xu
  $logPath = Join-Path $data 'overlay.log'
  Write-Host '[2b] waiting for the page to report itself ready'
  $ready = $false
  for ($i = 0; $i -lt 100 -and -not $ready; $i++) {
    Start-Sleep -Milliseconds 200
    $text = ReadLogText
    if ($text.Length -gt $logStart) { $ready = $text.Substring($logStart).Contains($pReady) }
  }
  if (-not $ready) { Write-Host '    page never reported ready - frames will likely be empty' }

  $headers = @{ 'x-skyline-token' = $meta.token }
  # Read and send as explicit UTF-8 bytes. Windows PowerShell 5.1 decodes a BOM-less
  # file as ANSI and encodes a [string] body as Latin-1, which turns the Chinese
  # lyrics into mojibake; the mangled text then carries lone surrogates and
  # PostWebMessageAsJson rejects it with E_INVALIDARG.
  $json  = [IO.File]::ReadAllText((Join-Path $bin 'selftest-lyrics.json'), [Text.Encoding]::UTF8)
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/lyrics" -f $meta.port) -Method Post `
    -Headers $headers -Body $bytes -ContentType 'application/json; charset=utf-8' | Out-Null
  Write-Host ("[3] lyrics pushed ({0} bytes)" -f $bytes.Length)

  Start-Sleep -Milliseconds $SettleMs

  Write-Host ("[4] capturing {0} frames" -f $Frames)
  for ($f = 0; $f -lt $Frames; $f++) {
    $h = [Native]::LyricWindow()
    if ($h -eq [IntPtr]::Zero) { Write-Host '    no visible window yet'; Start-Sleep -Milliseconds $IntervalMs; continue }

    $r = New-Object Native+RECT
    [Native]::GetWindowRect($h, [ref]$r) | Out-Null
    $w  = $r.Right - $r.Left
    $ht = $r.Bottom - $r.Top

    $bmp = New-Object System.Drawing.Bitmap($w, $ht)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($r.Left, $r.Top, 0, 0, (New-Object System.Drawing.Size($w, $ht)))
    $g.Dispose()
    $file = Join-Path $outDir ('frame{0:d2}.png' -f $f)
    $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    Write-Host ("    frame{0:d2}.png  {1}x{2} at {3},{4}" -f $f, $w, $ht, $r.Left, $r.Top)
    Start-Sleep -Milliseconds $IntervalMs
  }

  Write-Host '[5] log tail'
  $log = Join-Path $data 'overlay.log'
  if (Test-Path $log) { Get-Content $log -Tail 16 }
}
finally {
  if (-not $proc.HasExited) { $proc.Kill() }
  Write-Host '[6] done'
}
