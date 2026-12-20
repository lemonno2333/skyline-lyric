# Measure a captured frame instead of trusting it.
#
# The Read tool's PNG preview brightens and normalises the image, so a preview can look
# correct while the frame is nearly black or mostly empty. This reports numbers: the
# bounding box of the "ink" (bright pixels), its total area, the horizontal bands of text,
# and a coarse ASCII map of where the ink is.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\measure-frame.ps1 -Path bin\selftest\frame03.png
#
# ASCII only -- Windows PowerShell 5.1 reads .ps1 as ANSI and mangles non-ASCII.
param(
  [Parameter(Mandatory = $true)][string]$Path,
  # Sum of R+G+B above which a pixel counts as ink. The background is black plus a dim
  # accent glow (about 10% of the accent colour), so 300 keeps the glow out and keeps
  # white and accent-coloured text in.
  [int]$Threshold = 300,
  [int]$MapCols = 64,
  [int]$MapRows = 16
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$file = (Resolve-Path $Path).Path
$bmp = [System.Drawing.Bitmap]::FromFile($file)
try {
  $w = $bmp.Width; $h = $bmp.Height
  $minX = $w; $maxX = -1; $minY = $h; $maxY = -1; $count = 0
  # Per-row ink counts, and a coarse grid for the map.
  $rows = New-Object int[] $h
  $grid = New-Object 'int[,]' $MapRows, $MapCols

  for ($y = 0; $y -lt $h; $y++) {
    for ($x = 0; $x -lt $w; $x++) {
      $c = $bmp.GetPixel($x, $y)
      if (($c.R + $c.G + $c.B) -le $Threshold) { continue }
      $count++
      $rows[$y]++
      if ($x -lt $minX) { $minX = $x }
      if ($x -gt $maxX) { $maxX = $x }
      if ($y -lt $minY) { $minY = $y }
      if ($y -gt $maxY) { $maxY = $y }
      $gx = [Math]::Min([int]($x * $MapCols / $w), $MapCols - 1)
      $gy = [Math]::Min([int]($y * $MapRows / $h), $MapRows - 1)
      $grid[$gy, $gx]++
    }
  }

  Write-Host ("file      {0}" -f $file)
  Write-Host ("size      {0}x{1}   ink threshold {2}" -f $w, $h, $Threshold)
  Write-Host ("ink       {0} px ({1:N2}% of the frame)" -f $count, (100 * $count / ($w * $h)))
  if ($count -eq 0) { Write-Host 'bbox      (none -- the frame is empty)'; return }

  Write-Host ("bbox      x {0}..{1} ({2}px)   y {3}..{4} ({5}px)" -f `
    $minX, $maxX, ($maxX - $minX + 1), $minY, $maxY, ($maxY - $minY + 1))

  # Horizontal bands: runs of rows that contain ink, with their extent. One band per line
  # of text, so this is what says how tall the glyphs actually are.
  Write-Host 'bands     (rows with ink, grouped)'
  $inBand = $false; $bandTop = 0
  for ($y = 0; $y -le $h; $y++) {
    $has = ($y -lt $h) -and ($rows[$y] -gt 0)
    if ($has -and -not $inBand) { $inBand = $true; $bandTop = $y }
    elseif (-not $has -and $inBand) {
      $inBand = $false
      $peak = 0
      for ($k = $bandTop; $k -lt $y; $k++) { if ($rows[$k] -gt $peak) { $peak = $rows[$k] } }
      Write-Host ("          y {0}..{1}  height {2}px   peak {3} px/row" -f `
        $bandTop, ($y - 1), ($y - $bandTop), $peak)
    }
  }

  Write-Host ("map       {0}x{1} cells, # = ink, . = none" -f $MapCols, $MapRows)
  for ($gy = 0; $gy -lt $MapRows; $gy++) {
    $line = ''
    for ($gx = 0; $gx -lt $MapCols; $gx++) { $line += if ($grid[$gy, $gx] -gt 0) { '#' } else { '.' } }
    Write-Host ("          |{0}|" -f $line)
  }
} finally { $bmp.Dispose() }
