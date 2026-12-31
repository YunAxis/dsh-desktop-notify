# SPDX-License-Identifier: GPL-3.0-or-later
# raise-window.ps1 - bring the parent process's Electron window to the front.
#
# Electron hides its window instead of destroying it. The Host runs as a child
# of the Electron main process, so its parent pid identifies the window owner.
# This script enumerates that process's top-level Chrome widget windows, picks
# the largest one (the workspace window rather than a small welcome dialog),
# and preserves its display mode. It accepts no URL and writes no log.

param([Parameter(Mandatory = $true)][int]$ParentPid)
$ErrorActionPreference = 'Stop'

Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class DdnRaiseWindow {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
  public struct WINDOWPLACEMENT {
    public int length, flags, showCmd, minX, minY, maxX, maxY;
    public RECT rcNormalPosition;
  }
  public struct RECT { public int Left, Top, Right, Bottom; }
}
"@

$windows = New-Object System.Collections.Generic.List[object]
$callback = {
  param($handle, $state)
  [uint32]$ownerPid = 0
  [void][DdnRaiseWindow]::GetWindowThreadProcessId($handle, [ref]$ownerPid)
  if ($ownerPid -ne $ParentPid) { return $true }
  $className = New-Object System.Text.StringBuilder 128
  [void][DdnRaiseWindow]::GetClassName($handle, $className, 128)
  if ($className.ToString() -ne 'Chrome_WidgetWin_1') { return $true }
  $rect = New-Object DdnRaiseWindow+RECT
  if ([DdnRaiseWindow]::IsIconic($handle)) {
    # GetWindowRect reports the icon, which can be smaller than the welcome window.
    $placement = New-Object DdnRaiseWindow+WINDOWPLACEMENT
    $placement.length = [Runtime.InteropServices.Marshal]::SizeOf($placement)
    if (-not [DdnRaiseWindow]::GetWindowPlacement($handle, [ref]$placement)) { return $true }
    $rect = $placement.rcNormalPosition
  } elseif (-not [DdnRaiseWindow]::GetWindowRect($handle, [ref]$rect)) { return $true }
  $area = ([math]::Max(0, $rect.Right - $rect.Left)) * ([math]::Max(0, $rect.Bottom - $rect.Top))
  if ($area -le 0) { return $true }
  $windows.Add([pscustomobject]@{ Handle = $handle; Area = $area })
  return $true
}
[void][DdnRaiseWindow]::EnumWindows($callback, [IntPtr]::Zero)

$target = $windows | Sort-Object -Property Area -Descending | Select-Object -First 1
if ($null -eq $target) { exit 2 }
# SW_RESTORE also unmaximizes a visible window. Losing focus is not minimizing.
if ([DdnRaiseWindow]::IsIconic($target.Handle)) {
  [void][DdnRaiseWindow]::ShowWindow($target.Handle, 9) # SW_RESTORE
} elseif (-not [DdnRaiseWindow]::IsWindowVisible($target.Handle)) {
  [void][DdnRaiseWindow]::ShowWindow($target.Handle, 5) # SW_SHOW keeps the current size
}
# Activation can be asynchronous, denied, or redirected to an Electron modal.
# Request it once; visible alone does not mean foreground. Exit 3 triggers dsh://open.
[void][DdnRaiseWindow]::SetForegroundWindow($target.Handle)
for ($attempt = 0; $attempt -lt 6; $attempt++) {
  if ($attempt -gt 0) { Start-Sleep -Milliseconds 40 }
  $front = [DdnRaiseWindow]::GetForegroundWindow()
  if ($front -eq [IntPtr]::Zero) { continue }
  [uint32]$frontPid = 0
  [void][DdnRaiseWindow]::GetWindowThreadProcessId($front, [ref]$frontPid)
  if ($frontPid -eq $ParentPid -and [DdnRaiseWindow]::IsWindowVisible($target.Handle) -and
      -not [DdnRaiseWindow]::IsIconic($target.Handle)) { exit 0 }
}
exit 3
