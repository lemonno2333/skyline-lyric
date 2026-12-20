# Functional probe for the window rework (Phase B) -- verifies the two-window design.
#
# The design it verifies (the "why" is argued at length in overlay/src/main.cpp):
#
#   * WS_EX_TRANSPARENT is all-or-nothing and, on a layered window, skips the whole
#     subtree. So the toolbar and the lyric area cannot share one window: the lyric
#     window carries WS_EX_TRANSPARENT while locked (clicks fall through to the desktop)
#     and the toolbar is its own window that never carries it.
#   * A window hosting WebView2 can never consult its own WM_NCHITTEST: the WebView2
#     child windows cover the whole client rect and are asked first. So dragging and
#     resizing the lyric window are driven by the page (mousedown -> cmd -> the host
#     starts the native move/size loop), and the toolbar's own WndProc handles its
#     buttons natively.
#
# Two traps this script fell into once already -- do not reintroduce them:
#
#   1. WindowFromPoint is NOT a valid oracle here. The overlay is a layered window whose
#      content arrives through DirectComposition, and WindowFromPoint returned the same
#      foreign pid in every state, including over the toolbar where clicks demonstrably
#      work.
#
#   2. The lyric area must actually be painted before it can take any input at all.
#      #lyric starts at opacity 0 and only fades in once lyrics arrive, and a layered
#      window whose pixels are fully transparent is skipped by the OS hit test --
#      regardless of what WM_NCHITTEST would have said. So push lyrics first.
#
# Third trap, about injection: a drag built from SetCursorPos steps silently repositions
# nothing. SetCursorPos moves the pointer but does not feed a modal move loop. Relative
# MOUSEEVENTF_MOVE events are what the loop consumes -- see DragFrom.
#
# The oracle is therefore "who moved": a drag inside the lyric area moves either the
# overlay (unlocked -- the page asked the host for a move loop) or the notepad window
# placed underneath it (locked -- the click passed straight through). Both are read back
# with GetWindowRect, so nothing depends on log text or on z-order.
#
# The toolbar buttons are located by scanning the strip for the IDC_HAND cursor: the bar
# paints its buttons as HTCLIENT (hand) and the rest of the strip as HTCAPTION (arrow).
# That keeps the script independent of font metrics.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\probe-input.ps1
#
# ASCII only -- Windows PowerShell 5.1 reads .ps1 as ANSI and mangles non-ASCII.
param(
  # The canonical name is overlay.exe, but a running copy holds a lock on the file, so
  # verification builds go out under a dev name -- keep this pointing at the newest one,
  # a stale default reads as a product failure.
  [string]$Exe = 'overlay_dev5.exe',
  [int]$SettleMs = 1200
)

$ErrorActionPreference = 'Stop'

Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class W {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint f, IntPtr e);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string win);
  [DllImport("user32.dll")] public static extern IntPtr LoadCursor(IntPtr inst, int name);
  [DllImport("user32.dll")] public static extern bool GetCursorInfo(ref CURSORINFO ci);
  [DllImport("user32.dll")] public static extern IntPtr GetCapture();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int max);

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct CURSORINFO {
    public int cbSize; public int flags; public IntPtr hCursor; public POINT pt;
  }

  // The three windows are told apart by class name -- matching by pid is ambiguous now
  // that the process owns two top-level windows.
  public static IntPtr LyricWindow() { return FindWindow("SkylineLyricOverlay", null); }
  public static IntPtr ToolbarWindow() { return FindWindow("SkylineLyricToolbar", null); }

  public static int CursorHandle() {
    CURSORINFO ci = new CURSORINFO();
    ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
    if (!GetCursorInfo(ref ci)) return 0;
    return (int)ci.hCursor;
  }
  // IDC_HAND (32649) is only ever produced by the toolbar's own WM_SETCURSOR over a
  // button; nothing else in this process asks for it.
  public static bool OverButton() { return CursorHandle() == (int)LoadCursor(IntPtr.Zero, 32649); }

  // Drag with relative MOUSEEVENTF_MOVE steps, NOT SetCursorPos.
  //
  // SetCursorPos moves the pointer but does not feed a modal move loop: a caption drag
  // started after SetCursorPos-produced movement simply never repositions the window,
  // so every drag in the first two runs of this probe was a silent no-op while clicks
  // worked fine. Relative MOVE events are what the move loop actually consumes.
  //
  // Caveat: relative moves go through pointer acceleration, so the window travels
  // further than dx/dy ask for. That is fine here -- the assertions only ask whether a
  // window moved at all -- but do not read these numbers as the drag distance.
  public static void DragFrom(int x, int y, int dx, int dy) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(150);
    mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);   // LEFTDOWN
    System.Threading.Thread.Sleep(200);
    const int steps = 8;
    for (int i = 0; i < steps; i++) {
      mouse_event(0x0001, dx / steps, dy / steps, 0, IntPtr.Zero);   // MOVE (relative)
      System.Threading.Thread.Sleep(50);
    }
    System.Threading.Thread.Sleep(150);
    mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);   // LEFTUP
    System.Threading.Thread.Sleep(350);
  }

  public static void ClickAt(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(120);
    mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(70);
    mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(300);
  }

  public static void CtrlAlt(byte vk) {
    keybd_event(0x11, 0, 0, IntPtr.Zero);        // CTRL down
    keybd_event(0x12, 0, 0, IntPtr.Zero);        // ALT down
    System.Threading.Thread.Sleep(30);
    keybd_event(vk,   0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(30);
    keybd_event(vk,   0, 0x0002, IntPtr.Zero);   // KEYUP
    keybd_event(0x12, 0, 0x0002, IntPtr.Zero);
    keybd_event(0x11, 0, 0x0002, IntPtr.Zero);
    System.Threading.Thread.Sleep(300);
  }

  public static RECT RectOf(IntPtr h) {
    RECT r; GetWindowRect(h, out r); return r;
  }

  public static string WinName(IntPtr h) {
    if (h == IntPtr.Zero) return "(none)";
    uint pid; GetWindowThreadProcessId(h, out pid);
    var sb = new System.Text.StringBuilder(256);
    GetClassName(h, sb, sb.Capacity);
    return sb.ToString() + "[pid=" + pid + "]";
  }

  // Who currently owns the mouse, and who is foreground -- read immediately before a drag
  // that does nothing. Non-zero capture explains a swallowed press outright. Zero capture
  // with the witness window foreground proves the press never reached it, i.e. the lyric
  // window was still eating input; those two need opposite fixes, so measure, don't guess.
  public static string InputOwner() {
    return "capture=" + WinName(GetCapture()) + " foreground=" + WinName(GetForegroundWindow());
  }
}
'@
[W]::SetProcessDPIAware() | Out-Null

$bin  = 'E:\Re-BetterNCM\skyline-lyric\overlay\bin'
$data = 'C:\betterncm\skyline-overlay'
$port = Join-Path $data 'port.json'
$log  = Join-Path $data 'overlay.log'

$script:pass = 0; $script:fail = 0
function Check($name, $cond, $detail) {
  if ($cond) { $script:pass++; Write-Host ("  PASS  {0}" -f $name) }
  else       { $script:fail++; Write-Host ("  FAIL  {0}   [{1}]" -f $name, $detail) }
}
function SameRect($a, $b) {
  return ($a.Left -eq $b.Left) -and ($a.Top -eq $b.Top) -and
         ($a.Right -eq $b.Right) -and ($a.Bottom -eq $b.Bottom)
}

# Start from a clean slate: no stale settings, no stale port.
Remove-Item (Join-Path $data 'settings.ini') -ErrorAction SilentlyContinue
if (Test-Path $port) { [IO.File]::Delete($port) }

# A notepad window sits underneath the overlay and acts as the witness: the overlay is
# TOPMOST, so a click only reaches notepad if the overlay lets it through.
Write-Host '[0] launching the witness window (notepad)'
$np = Start-Process notepad -PassThru
Start-Sleep -Milliseconds 1200
$np.Refresh()
$npH = $np.MainWindowHandle
if ($npH -eq [IntPtr]::Zero) { throw 'notepad has no main window' }

$SWP_NOACTIVATE_NOZORDER = 0x0010 -bor 0x0004

# Geometry. The panel is 120,120 1040x300; its top 36px are the toolbar window, so the
# lyric window is 120,156 .. 1160,420. Both windows get dragged during the probe, which
# would move the probe point off its target -- so re-park them before each drag instead
# of tracking positions.
$OVERLAY_HOME = @{ X = 120; Y = 120; W = 1040; H = 300 }
# Notepad is parked so that its title bar (about 31px tall) sits under the probe point.
$NOTEPAD_HOME = @{ X = 200; Y = 175; W = 900;  H = 500 }
# The single probe point: on notepad's title bar AND well inside the overlay's lyric
# area (client-relative ~230,34 -- clear of the 8px resize border, so it is a drag).
$P = @{ X = 350; Y = 190 }

Write-Host ("[1] launching {0}" -f $Exe)
$proc = Start-Process -FilePath (Join-Path $bin $Exe) -PassThru

try {
  for ($i = 0; $i -lt 150 -and -not (Test-Path $port); $i++) { Start-Sleep -Milliseconds 200 }
  if (-not (Test-Path $port)) { throw 'port.json never appeared' }

  $meta = Get-Content $port -Raw | ConvertFrom-Json
  # Push lyrics: #lyric stays at opacity 0 until the first payload, and a fully
  # transparent region of a layered window is not hit-testable at all.
  $json  = [IO.File]::ReadAllText((Join-Path $bin 'selftest-lyrics.json'), [Text.Encoding]::UTF8)
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/lyrics" -f $meta.port) -Method Post `
    -Headers @{ 'x-skyline-token' = $meta.token } -Body $bytes `
    -ContentType 'application/json; charset=utf-8' | Out-Null
  Start-Sleep -Milliseconds $SettleMs

  $h    = [W]::LyricWindow()
  $bar  = [W]::ToolbarWindow()
  if ($h -eq [IntPtr]::Zero)   { throw 'no lyric window' }
  if ($bar -eq [IntPtr]::Zero) { throw 'no toolbar window' }

  function ParkWitness {
    [W]::SetWindowPos($npH, [IntPtr]::Zero, $NOTEPAD_HOME.X, $NOTEPAD_HOME.Y,
                      $NOTEPAD_HOME.W, $NOTEPAD_HOME.H, 0x0010) | Out-Null
    Start-Sleep -Milliseconds 350

    # The witness must be the *active* window before a drag on its title bar, not merely
    # the window under the point: the first press on an inactive window is spent on the
    # activation, so the drag that follows moves nothing. Measured, with GetCapture()
    # reporting no capture either time: while another process held the foreground the
    # first drag moved nothing and the second one worked; once the witness was active the
    # first drag worked. So this was the probe failing to state its own precondition, not
    # the overlay letting a click through -- in fact that first press reaching the witness
    # is *why* it became foreground.
    #
    # The waking click goes to the witness's client area, deliberately below the overlay,
    # so it neither hits the overlay nor starts a caption drag. SetForegroundWindow alone
    # is often refused for a background process, hence the click as the real mechanism.
    [W]::SetForegroundWindow($npH) | Out-Null
    [W]::ClickAt(($NOTEPAD_HOME.X + 500), ($NOTEPAD_HOME.Y + 325))
    $script:fg = [W]::InputOwner()
    $script:n  = [W]::RectOf($npH)
  }

  function ParkBoth {
    [W]::SetWindowPos($h, [IntPtr]::Zero, $OVERLAY_HOME.X, ($OVERLAY_HOME.Y + 36),
                      $OVERLAY_HOME.W, ($OVERLAY_HOME.H - 36), $SWP_NOACTIVATE_NOZORDER) | Out-Null
    Start-Sleep -Milliseconds 250
    # Notepad goes to HWND_TOP (not NOZORDER): it has to be the window *directly* under
    # the probe point, otherwise a click that correctly fell through the overlay lands on
    # whatever else happens to be there -- a console window, the desktop -- and the
    # "fell through" assertion reads as a failure while the overlay is behaving perfectly.
    ParkWitness
    $script:o  = [W]::RectOf($h)
    $script:b  = [W]::RectOf($bar)
  }

  # Ground truth for the lock state, straight out of settings.ini -- the host persists it
  # on every transition. Reading it back beats inferring the state from behaviour, so a
  # failing assertion says whether the state is wrong or the hit-testing is.
  function LockState {
    $ini = Join-Path $data 'settings.ini'
    if (-not (Test-Path $ini)) { return '?' }
    $m = [regex]::Match([IO.File]::ReadAllText($ini), 'locked=(\d)')
    if (-not $m.Success) { return '?' }
    if ($m.Groups[1].Value -eq '1') { return 'locked' } else { return 'unlocked' }
  }

  # Buttons are found by cursor shape rather than by arithmetic, so this stays correct
  # whatever the font metrics turn out to be. Returns runs left to right.
  #
  # Minimum width matters: the very first sample can still read the cursor left over from
  # wherever it was before the sweep (the UI thread is busy with WebView2 and does not
  # always get to WM_SETCURSOR within one step), which shows up as a one-sample hand blip
  # at the left edge. A real button is ~44px wide, so anything under 16px is noise.
  function FindButtons($barRect) {
    $y = $barRect.Top + [int](($barRect.Bottom - $barRect.Top) / 2)
    $runs = @(); $cur = $null
    for ($x = $barRect.Right - 200; $x -lt $barRect.Right - 2; $x += 4) {
      [W]::SetCursorPos($x, $y) | Out-Null
      Start-Sleep -Milliseconds 60
      if ([W]::OverButton()) {
        if ($null -eq $cur) { $cur = @{ A = $x; B = $x } } else { $cur.B = $x }
      } elseif ($null -ne $cur) { $runs += $cur; $cur = $null }
    }
    if ($null -ne $cur) { $runs += $cur }
    # The leading comma matters. PowerShell unrolls a one-element array on return, so a
    # function returning exactly one run hands back a bare Hashtable -- and Hashtable.Count
    # is its number of keys (2: A and B), not the number of runs. That read as "two buttons
    # while locked" and threw every later step one toggle out of phase.
    return ,@($runs | Where-Object { ($_.B - $_.A) -ge 16 })
  }
  function Describe($runs) {
    if ($runs.Count -eq 0) { return '(none)' }
    return (($runs | ForEach-Object { '{0}..{1}' -f $_.A, $_.B }) -join ' ')
  }

  # ── structure ─────────────────────────────────────────────────────────
  Write-Host ''
  Write-Host '[2] structure: the toolbar sits flush on top of the lyric window'
  ParkBoth
  Write-Host ("    toolbar = {0},{1} {2}x{3}" -f $script:b.Left, $script:b.Top,
              ($script:b.Right - $script:b.Left), ($script:b.Bottom - $script:b.Top))
  Write-Host ("    lyric   = {0},{1} {2}x{3}" -f $script:o.Left, $script:o.Top,
              ($script:o.Right - $script:o.Left), ($script:o.Bottom - $script:o.Top))
  Check 'toolbar is flush above the lyric window' `
        (($script:b.Bottom -eq $script:o.Top) -and ($script:b.Left -eq $script:o.Left) -and
         ($script:b.Right -eq $script:o.Right)) `
        ("bar {0}..{1} lyric {2}..{3}" -f $script:b.Left, $script:b.Right, $script:o.Left, $script:o.Right)

  $runs = FindButtons $script:b
  Check 'two toolbar buttons visible while unlocked' ($runs.Count -eq 2) ("runs={0}" -f (Describe $runs))
  if ($runs.Count -lt 2) { throw 'cannot locate the toolbar buttons' }
  # Laid out right to left: [lock] then [close]
  $btnLock  = [int](($runs[0].A + $runs[0].B) / 2)
  $btnClose = [int](($runs[1].A + $runs[1].B) / 2)
  $btnY     = $script:b.Top + [int](($script:b.Bottom - $script:b.Top) / 2) - 1
  Write-Host ("    lock button at x={0}, close at x={1}, y={2}" -f $btnLock, $btnClose, $btnY)

  # ── unlocked ──────────────────────────────────────────────────────────
  Write-Host ''
  Write-Host '[3] unlocked: a drag in the lyric area should move the panel'
  ParkBoth; $o0 = $script:o; $np0 = $script:n; $b0 = $script:b
  Write-Host ("    state={0}" -f (LockState))
  [W]::DragFrom($P.X, $P.Y, 60, 40)
  $o1 = [W]::RectOf($h); $np1 = [W]::RectOf($npH); $b1 = [W]::RectOf($bar)
  Check 'lyric window moved' (-not (SameRect $o0 $o1)) ("{0},{1} -> {2},{3}" -f $o0.Left, $o0.Top, $o1.Left, $o1.Top)
  Check 'notepad did NOT move (the overlay took the drag)' (SameRect $np0 $np1) ("{0},{1} -> {2},{3}" -f $np0.Left, $np0.Top, $np1.Left, $np1.Top)
  # The toolbar is a separate window and must be dragged along by the host, not by the
  # system -- if it drifts the panel visibly splits in two.
  Check 'toolbar followed the lyric window' `
        (($b1.Left -eq $o1.Left) -and ($b1.Right -eq $o1.Right) -and ($b1.Bottom -eq $o1.Top)) `
        ("bar {0},{1} lyric {2},{3}" -f $b1.Left, $b1.Bottom, $o1.Left, $o1.Top)

  # ── lock via the toolbar ──────────────────────────────────────────────
  Write-Host ''
  Write-Host '[4] click the lock button, then drag the lyric area again'
  ParkBoth; $o2 = $script:o; $np2 = $script:n
  [W]::ClickAt($btnLock, $btnY)
  Start-Sleep -Milliseconds 300
  Write-Host ("    state after the click = {0}" -f (LockState))
  Check 'the lock button locked the window' ((LockState) -eq 'locked') (LockState)

  Write-Host ("    before the first drag: {0}" -f [W]::InputOwner())
  # A precondition, not a result: if the witness is inactive the drag below is spent on
  # activating it, and the failure would say nothing about the overlay.
  Check 'witness is the foreground window before the drag' ($script:fg -match 'Notepad') $script:fg
  [W]::DragFrom($P.X, $P.Y, 60, 40)
  $o3 = [W]::RectOf($h); $np3 = [W]::RectOf($npH)
  Check 'lyric window did NOT move (locked)' (SameRect $o2 $o3) ("{0},{1} -> {2},{3}" -f $o2.Left, $o2.Top, $o3.Left, $o3.Top)
  # The point of the whole redesign: the drag fell through the lyric area to the window
  # underneath, which dragged by its title bar.
  Check 'the drag fell through to notepad' (-not (SameRect $np2 $np3)) ("{0},{1} -> {2},{3}" -f $np2.Left, $np2.Top, $np3.Left, $np3.Top)

  # Repeated on purpose, and twice, to tell apart the two ways a lone failure can happen:
  #
  #   * Works once the witness alone is re-parked -> nothing was wrong with the overlay;
  #     the press was being spent elsewhere (an inactive witness, in the case that was
  #     actually measured here).
  #   * Only works after ParkBoth -> the WS_EX_TRANSPARENT that went on at lock time had
  #     not taken effect for hit testing yet; ParkBoth repositions the lyric window, which
  #     forces a layered window's hit region to be recomputed.
  #
  # So the middle drag re-parks the witness *only*: re-parking the lyric window would hand
  # it exactly the SetWindowPos the second explanation depends on and prove nothing. And
  # simply not re-parking anything does not work either -- the drag above moved the witness
  # out from under the probe point (it is at 259,217 by then, and the point at y=190 is
  # past its top edge), so that drag would land on the desktop and move nothing whatever
  # the overlay did.
  #
  # The two need opposite fixes, so guessing here would waste a build.
  ParkWitness
  $np3b = $script:n   # read *after* the re-park, or the check passes without any drag
  Write-Host ("    before the second drag: {0}" -f [W]::InputOwner())
  [W]::DragFrom($P.X, $P.Y, -50, -30)
  $np3c = [W]::RectOf($npH)
  Check 'a second drag, witness re-parked, also falls through' `
        (-not (SameRect $np3b $np3c)) ("{0},{1} -> {2},{3}" -f $np3b.Left, $np3b.Top, $np3c.Left, $np3c.Top)

  ParkBoth; $np3d = $script:n
  [W]::DragFrom($P.X, $P.Y, 50, 30)
  $np3e = [W]::RectOf($npH)
  Check 'a third drag, after re-parking both, falls through' `
        (-not (SameRect $np3d $np3e)) ("{0},{1} -> {2},{3}" -f $np3d.Left, $np3d.Top, $np3e.Left, $np3e.Top)

  # Meanwhile the toolbar itself must still be fully live -- this is the requirement the
  # whole two-window split exists to satisfy.
  ParkBoth
  $runsLocked = FindButtons $script:b
  Check 'one button left while locked (unlock only)' ($runsLocked.Count -eq 1) ("runs={0}" -f (Describe $runsLocked))

  # ── unlock again, from the toolbar, while locked ──────────────────────
  Write-Host ''
  Write-Host '[5] click the unlock button -- the toolbar must be clickable WHILE locked'
  if ($runsLocked.Count -eq 1) {
    $btnSolo = [int](($runsLocked[0].A + $runsLocked[0].B) / 2)
    Write-Host ("    unlock button at x={0}" -f $btnSolo)
    [W]::ClickAt($btnSolo, $btnY)
    Start-Sleep -Milliseconds 300
    Write-Host ("    state after the click = {0}" -f (LockState))
    Check 'the toolbar was clickable while the lyric area was click-through' ((LockState) -eq 'unlocked') (LockState)
  } else {
    Check 'could locate the unlock button' $false ("runs={0}" -f $runsLocked.Count)
  }
  ParkBoth; $o4 = $script:o; $np4 = $script:n
  [W]::DragFrom($P.X, $P.Y, -60, -40)
  $o5 = [W]::RectOf($h); $np5 = [W]::RectOf($npH)
  Check 'lyric window moves again' (-not (SameRect $o4 $o5)) ("{0},{1} -> {2},{3}" -f $o4.Left, $o4.Top, $o5.Left, $o5.Top)
  Check 'notepad stayed put (the overlay took it back)' (SameRect $np4 $np5) ("{0},{1} -> {2},{3}" -f $np4.Left, $np4.Top, $np5.Left, $np5.Top)

  # ── the same two states via the Ctrl+Alt+L hotkey ─────────────────────
  #
  # Asserted as a *toggle* against the state actually observed, not against an assumed
  # target. The earlier version hard-coded "a locked window must not move", which fails
  # for the right behaviour whenever the probe enters this section a toggle out of phase.
  Write-Host ''
  Write-Host '[6] the same two states via the Ctrl+Alt+L hotkey'
  ParkBoth; $o6 = $script:o; $np6 = $script:n
  $before6 = LockState
  [W]::CtrlAlt(0x4C)
  $after6 = LockState
  Write-Host ("    state after the hotkey = {0} (was {1})" -f $after6, $before6)
  Check 'the hotkey toggled the lock state' ($after6 -ne $before6) ("{0} -> {1}" -f $before6, $after6)
  Check 'witness is the foreground window before the drag' ($script:fg -match 'Notepad') $script:fg

  [W]::DragFrom($P.X, $P.Y, 50, 30)
  $o7 = [W]::RectOf($h); $np7 = [W]::RectOf($npH)
  if ($after6 -eq 'locked') {
    Check 'locked: lyric window did NOT move' (SameRect $o6 $o7) ("{0},{1} -> {2},{3}" -f $o6.Left, $o6.Top, $o7.Left, $o7.Top)
    Check 'locked: the drag fell through to notepad' (-not (SameRect $np6 $np7)) ("{0},{1} -> {2},{3}" -f $np6.Left, $np6.Top, $np7.Left, $np7.Top)
  } else {
    Check 'unlocked: lyric window moved' (-not (SameRect $o6 $o7)) ("{0},{1} -> {2},{3}" -f $o6.Left, $o6.Top, $o7.Left, $o7.Top)
    Check 'unlocked: notepad stayed put' (SameRect $np6 $np7) ("{0},{1} -> {2},{3}" -f $np6.Left, $np6.Top, $np7.Left, $np7.Top)
  }

  $before7 = LockState
  [W]::CtrlAlt(0x4C)
  $after7 = LockState
  Write-Host ("    state after the second hotkey = {0} (was {1})" -f $after7, $before7)
  Check 'the second hotkey toggled it back' ($after7 -ne $before7) ("{0} -> {1}" -f $before7, $after7)

  ParkBoth; $o8 = $script:o
  [W]::DragFrom($P.X, $P.Y, 40, 20)
  $o9 = [W]::RectOf($h)
  if ($after7 -eq 'locked') {
    Check 'back to locked: lyric window did NOT move' (SameRect $o8 $o9) ("{0},{1} -> {2},{3}" -f $o8.Left, $o8.Top, $o9.Left, $o9.Top)
  } else {
    Check 'back to unlocked: lyric window moves again' (-not (SameRect $o8 $o9)) ("{0},{1} -> {2},{3}" -f $o8.Left, $o8.Top, $o9.Left, $o9.Top)
  }

  # ── settings ──────────────────────────────────────────────────────────
  Write-Host ''
  Write-Host '[7] settings.ini'
  $iniPath = Join-Path $data 'settings.ini'
  if (Test-Path $iniPath) {
    $ini = [IO.File]::ReadAllText($iniPath)
    $m = [regex]::Match($ini, 'rect=(-?\d+),(-?\d+),(-?\d+),(-?\d+)')
    Check 'rect persisted' $m.Success $ini
    if ($m.Success) {
      # rect covers the whole panel including the toolbar strip, so its height must be
      # the lyric window's height plus the toolbar's -- not the lyric height alone.
      $ph = [int]$m.Groups[4].Value - [int]$m.Groups[2].Value
      $barH = $script:b.Bottom - $script:b.Top
      Check 'rect covers the whole panel (toolbar included)' ($ph -eq ($OVERLAY_HOME.H)) `
            ("rect height={0} expected={1} barH={2}" -f $ph, $OVERLAY_HOME.H, $barH)
    }
    Check 'min size persisted' ($ini -match 'minWidth=360') $ini
    Check 'toolbar height persisted' ($ini -match 'toolbarHeight=36') $ini
  } else {
    Check 'settings.ini exists' $false 'missing'
  }

  # ── log ───────────────────────────────────────────────────────────────
  Write-Host ''
  Write-Host '[8] log: lock/unlock transitions and the click-through style'
  # Patterns built from code points so this file can stay ASCII-only: PowerShell 5.1
  # reads .ps1 as ANSI, so literal Chinese here would be mangled and never match the
  # UTF-8 log. (It silently matched nothing until this was fixed.)
  $pLocked   = [string]([char]0x9501 + [char]0x5B9A)   # suo-ding
  $pUnlocked = [string]([char]0x89E3 + [char]0x9501)   # jie-suo
  Select-String -Path $log -Pattern "$pLocked|$pUnlocked|WS_EX_TRANSPARENT" -Encoding UTF8 |
    Select-Object -Last 12 | ForEach-Object { Write-Host ('    ' + $_.Line.Trim()) }
}
finally {
  if (-not $proc.HasExited) { $proc.Kill() }
  if (-not $np.HasExited) { $np.Kill() }
  Write-Host ''
  Write-Host ("==== {0} passed, {1} failed ====" -f $script:pass, $script:fail)
}
