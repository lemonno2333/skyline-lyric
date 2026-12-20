# Does the lyric font actually follow the window size?
#
# Phase D's whole promise is "the lyrics take the best values inside this window", so the
# interesting case is every window size other than the one the self-test happens to run at.
# This launches the host, pushes one static line (playing=false, so nothing animates and a
# frame is a stable thing to measure), then resizes the lyric window through a list of sizes
# and measures the rendered glyph band at each one.
#
# The expectation is not hard-coded per size: the script derives it with the same formula the
# renderer uses (box -> current font size), so a change to that formula shows up here as a
# disagreement rather than as a silently updated table.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\measure-resize.ps1
#
# ASCII only -- Windows PowerShell 5.1 reads .ps1 as ANSI and mangles non-ASCII.
param(
  [string]$Exe = 'overlay_dev.exe',
  [string]$Sizes = '1040x264,1600x500,600x200,360x140,1920x900',
  [int]$SettleMs = 420
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class RZ {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string w);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after,
    int x, int y, int cx, int cy, uint flags);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }

  // By class, not by pid: the toolbar strip is its own top-level window and tends to come
  // back first when enumerating a process.
  public static IntPtr Lyric() { return FindWindow("SkylineLyricOverlay", null); }
  public static IntPtr Toolbar() { return FindWindow("SkylineLyricToolbar", null); }
}
'@
[RZ]::SetProcessDPIAware() | Out-Null

$bin    = 'E:\Re-BetterNCM\skyline-lyric\overlay\bin'
$data   = 'C:\betterncm\skyline-overlay'
$port   = Join-Path $data 'port.json'
$outDir = Join-Path $bin 'resize'
$logPath = Join-Path $data 'overlay.log'

if (Test-Path $outDir) { [IO.Directory]::Delete($outDir, $true) }
[IO.Directory]::CreateDirectory($outDir) | Out-Null
if (Test-Path $port) { [IO.File]::Delete($port) }

# Same share-mode dance as selftest.ps1: the host keeps the log open for writing and does not
# share for plain reads.
function ReadLogText {
  if (-not (Test-Path $logPath)) { return '' }
  $fs = [IO.File]::Open($logPath, [IO.FileMode]::Open, [IO.FileAccess]::Read,
                        [IO.FileShare]::ReadWrite)
  try { return (New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)).ReadToEnd() }
  finally { $fs.Dispose() }
}

# One long-ish line plus a translation, held still. Built with \u escapes so this file stays
# pure ASCII: that line is 7 CJK characters, meaning "night spills over the skyline".
$payload = '{"title":"resize","positionMs":2000,"playing":false,"lines":['
$payload += '{"time":0,"duration":6000,'
$payload += '"text":"\u591c\u8272\u6f2b\u8fc7\u5929\u9645\u7ebf",'
$payload += '"translation":"Night spills over the skyline"}]}'

# PowerShell variable names are case-insensitive: an accumulator called $sizes would be the
# same variable as the $Sizes parameter, and assigning @() to it wiped the size list before
# it was ever read -- which surfaced much later as a window resized to 0x0.
$plan = @()
foreach ($spec in $Sizes.Split(',')) {
  $wh = $spec.Trim().Split('x')
  $plan += [pscustomobject]@{ W = [int]$wh[0]; H = [int]$wh[1] }
}
Write-Host ("    sizes: {0}" -f (($plan | ForEach-Object { "$($_.W)x$($_.H)" }) -join ' '))

Write-Host ("[1] launching {0}" -f $Exe)
$logStart = (ReadLogText).Length
$proc = Start-Process -FilePath (Join-Path $bin $Exe) -PassThru

# The renderer's box -> font formula, transcribed so this script can disagree with it.
function ExpectedFont([int]$w, [int]$h) {
  $byHeight = $h * 0.34
  $byWidth = ($w * 0.88) / 12
  $f = [Math]::Min($byHeight, $byWidth)
  if ($f -lt 12) { $f = 12 }
  if ($f -gt 140) { $f = 140 }
  return $f
}

# Tallest run of ink-bearing rows = the current line, i.e. the one whose font size we set.
# Returns the band height and the width of the ink inside that band.
function TallestBand([string]$path, [int]$threshold = 300) {
  $bmp = [System.Drawing.Bitmap]::FromFile($path)
  try {
    $w = $bmp.Width; $h = $bmp.Height
    $rows = New-Object int[] $h
    $minX = New-Object int[] $h
    $maxX = New-Object int[] $h
    for ($y = 0; $y -lt $h; $y++) { $minX[$y] = $w; $maxX[$y] = -1 }
    for ($y = 0; $y -lt $h; $y++) {
      for ($x = 0; $x -lt $w; $x++) {
        $c = $bmp.GetPixel($x, $y)
        if (($c.R + $c.G + $c.B) -le $threshold) { continue }
        $rows[$y]++
        if ($x -lt $minX[$y]) { $minX[$y] = $x }
        if ($x -gt $maxX[$y]) { $maxX[$y] = $x }
      }
    }
    $bestTop = -1; $bestH = 0; $bestW = 0
    $top = -1
    for ($y = 0; $y -le $h; $y++) {
      $has = ($y -lt $h) -and ($rows[$y] -gt 0)
      if ($has -and $top -lt 0) { $top = $y }
      elseif (-not $has -and $top -ge 0) {
        $bh = $y - $top
        if ($bh -gt $bestH) {
          $bestH = $bh; $bestTop = $top
          $lo = $w; $hi = -1
          for ($k = $top; $k -lt $y; $k++) {
            if ($minX[$k] -lt $lo) { $lo = $minX[$k] }
            if ($maxX[$k] -gt $hi) { $hi = $maxX[$k] }
          }
          $bestW = if ($hi -ge $lo) { $hi - $lo + 1 } else { 0 }
        }
        $top = -1
      }
    }
    return [pscustomobject]@{ Height = $bestH; Width = $bestW; Top = $bestTop }
  } finally { $bmp.Dispose() }
}

$pass = 0; $fail = 0
function Verdict([string]$name, [bool]$ok_, [string]$detail) {
  if ($ok_) { $script:pass++; Write-Host ("  ok   {0}  {1}" -f $name, $detail) }
  else { $script:fail++; Write-Host ("  FAIL {0}  {1}" -f $name, $detail) }
}

try {
  Write-Host '[2] waiting for the host'
  for ($i = 0; $i -lt 150 -and -not (Test-Path $port); $i++) { Start-Sleep -Milliseconds 200 }
  if (-not (Test-Path $port)) { throw 'port.json never appeared - host failed to start' }
  $meta = Get-Content $port -Raw | ConvertFrom-Json
  Write-Host ("    port={0} pid={1}" -f $meta.port, $meta.pid)

  # Pattern from code points; the file is read as ANSI by PowerShell 5.1.
  $pReady = [string]([char]0x9875 + [char]0x9762 + [char]0x5C31 + [char]0x7EEA)
  $ready = $false
  for ($i = 0; $i -lt 100 -and -not $ready; $i++) {
    Start-Sleep -Milliseconds 200
    $t = ReadLogText
    if ($t.Length -gt $logStart) { $ready = $t.Substring($logStart).Contains($pReady) }
  }
  if (-not $ready) { Write-Host '    page never reported ready - frames will be empty' }

  $h = [RZ]::Lyric()
  if ($h -eq [IntPtr]::Zero) { throw 'lyric window not found' }

  $bytes = [Text.Encoding]::UTF8.GetBytes($payload)
  Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/lyrics" -f $meta.port) -Method Post `
    -Headers @{ 'x-skyline-token' = $meta.token } -Body $bytes `
    -ContentType 'application/json; charset=utf-8' | Out-Null
  Start-Sleep -Milliseconds 700

  $i = 0
  foreach ($sz in $plan) {
    $r0 = New-Object RZ+RECT
    [RZ]::GetWindowRect($h, [ref]$r0) | Out-Null
    [RZ]::SetWindowPos($h, [IntPtr]::Zero, $r0.Left, $r0.Top, $sz.W, $sz.H, 0x0014) | Out-Null
    Start-Sleep -Milliseconds $SettleMs

    $r = New-Object RZ+RECT
    $okRect = [RZ]::GetWindowRect($h, [ref]$r)
    $aw = $r.Right - $r.Left; $ah = $r.Bottom - $r.Top
    if (-not $okRect -or $aw -le 0 -or $ah -le 0) {
      Write-Host ("  !! GetWindowRect ok={0} rect={1},{2}..{3},{4} hwnd={5}" -f `
        $okRect, $r.Left, $r.Top, $r.Right, $r.Bottom, $h)
      throw "no usable window rect at size $($sz.W)x$($sz.H)"
    }
    $file = Join-Path $outDir ('size{0:d2}_{1}x{2}.png' -f $i, $sz.W, $sz.H)

    $bmp = New-Object System.Drawing.Bitmap($aw, $ah)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($r.Left, $r.Top, 0, 0, (New-Object System.Drawing.Size($aw, $ah)))
    $g.Dispose()
    $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()

    $exp = ExpectedFont $aw $ah
    $band = TallestBand $file
    $ratio = if ($exp -gt 0) { $band.Height / $exp } else { 0 }
    $label = "{0}x{1}" -f $aw, $ah

    Write-Host ("[{0}] asked {1}x{2} -> got {3}   expect font {4:N1}px" -f `
      $i, $sz.W, $sz.H, $label, $exp)
    Verdict "size honored" (($aw -eq $sz.W) -and ($ah -eq $sz.H)) `
      ("{0}x{1}" -f $aw, $ah)
    Verdict "glyph band tracks the derived font" (($band.Height -gt 0) -and `
      ([Math]::Abs($ratio - 1) -le 0.12)) `
      ("band {0}px = {1:N2} x expect, ink width {2}px" -f $band.Height, $ratio, $band.Width)

    # The toolbar is a separate window that follows the panel; if the resize broke that,
    # the bar would be left behind and the two would drift apart.
    $tb = [RZ]::Toolbar()
    if ($tb -ne [IntPtr]::Zero) {
      $tr = New-Object RZ+RECT
      [RZ]::GetWindowRect($tb, [ref]$tr) | Out-Null
      Verdict "toolbar stayed flush on top" `
        (($tr.Left -eq $r.Left) -and ($tr.Right -eq $r.Right) -and ($tr.Bottom -eq $r.Top)) `
        ("bar x {0}..{1} bottom {2} vs panel top {3}" -f $tr.Left, $tr.Right, $tr.Bottom, $r.Top)
    }
    $i++
  }

  Write-Host ''
  # -- long line: the per-line shrink-to-fit path --
  # The plan asks to confirm "long lines do not overflow". 16 characters is short enough that
  # the shrink stays above its 0.6 floor, yet long enough that the two candidate width
  # boundaries disagree: against the full lyric area (1040px) the fit predicts 0.92*1040/(16*
  # base) = 0.784 x base = 59.8px, while against the 0.78W central column (811px) it would
  # predict 46.6px. So the measured band says which boundary is really in use.
  $back = $plan[0]
  $r0 = New-Object RZ+RECT
  [RZ]::GetWindowRect($h, [ref]$r0) | Out-Null
  [RZ]::SetWindowPos($h, [IntPtr]::Zero, $r0.Left, $r0.Top, $back.W, $back.H, 0x0014) | Out-Null
  Start-Sleep -Milliseconds 300

  # A 16-character line, assembled from code points: PowerShell 5.1 reads this file as ANSI
  # (the codepage here is 936) and has no \u escape of its own, so non-ASCII cannot appear
  # literally in a .ps1 -- it would arrive as mojibake and the measured width would be of the
  # wrong string entirely. The body is sent as UTF-8 bytes below, so the host receives real
  # characters. (The seven leading code points are the line used above.)
  $longText = [string]::Join('', [char[]]@(0x591c, 0x8272, 0x6f2b, 0x8fc7, 0x5929, 0x9645, 0x7ebf, 0x8def, 0x706f, 0x628a, 0x5f71, 0x5b50, 0x62c9, 0x5f97, 0x5f88, 0x957f))
  $longPayload = '{"title":"resize-long","positionMs":2000,"playing":false,"lines":['
  $longPayload += '{"time":0,"duration":6000,"text":"' + $longText + '"}]}'

  $lb = [Text.Encoding]::UTF8.GetBytes($longPayload)
  Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/lyrics" -f $meta.port) -Method Post `
    -Headers @{ 'x-skyline-token' = $meta.token } -Body $lb `
    -ContentType 'application/json; charset=utf-8' | Out-Null
  Start-Sleep -Milliseconds 800

  $r = New-Object RZ+RECT
  [RZ]::GetWindowRect($h, [ref]$r) | Out-Null
  $file = Join-Path $outDir 'longline.png'
  $bmp = New-Object System.Drawing.Bitmap(($r.Right - $r.Left), ($r.Bottom - $r.Top))
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($r.Left, $r.Top, 0, 0,
    (New-Object System.Drawing.Size(($r.Right - $r.Left), ($r.Bottom - $r.Top))))
  $g.Dispose()
  $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()

  $base = ExpectedFont $back.W $back.H
  $wantRatio = (($back.W * 0.92) / (16 * $base))
  $band = TallestBand $file
  $gotRatio = $band.Height / $base
  $limit = $back.W * 0.92
  Write-Host ("[5] 16 chars at {0}x{1}   base font {2:N1}px" -f $back.W, $back.H, $base)
  Verdict "long line shrank below the base font" ($gotRatio -lt 1) `
    ("band {0}px = {1:N3} x base" -f $band.Height, $gotRatio)
  # The lower bound is the real assertion here: the shrink limit is the lyric area's 0.92W, but
  # the line's own box is only the 0.78W central column, so a line the fit logic calls "fits"
  # can still wrap there -- and a wrapped line's ink is capped at the box, near 811px. Requiring
  # the ink to reach 0.92W is what proves it stayed on one line. (The one word being sung is
  # scaled 1.08x, which widens the ink by a few px, hence the tolerance.)
  Verdict "shrink matches the lyric-area boundary, not the 0.78W column" `
    ([Math]::Abs($gotRatio - $wantRatio) -le 0.12) `
    ("{0:N3} vs predicted {1:N3} (0.78W column would be 0.611)" -f $gotRatio, $wantRatio)
  Verdict "long line stays inside the lyric area" `
    (($band.Width -le $limit + 20) -and ($band.Width -ge $limit - 40)) `
    ("ink {0}px, want {1:N0}px (a line wrapped at the 0.78W box would cap near 811px)" -f `
      $band.Width, $limit)

  Write-Host ''
  Write-Host ("[6] {0} passed, {1} failed" -f $pass, $fail)
}
finally {
  if (-not $proc.HasExited) { $proc.Kill() }
  Write-Host '[4] done'
}
