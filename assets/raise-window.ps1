# SPDX-License-Identifier: GPL-3.0-or-later
# raise-window.ps1 - restore the Electron main window of the parent process.
#
# Electron hides its window instead of destroying it. The Host runs as a child
# of the Electron main process, so its parent pid identifies the window owner.
# This script enumerates that process's top-level Chrome widget windows, picks
# the largest one (the workspace window rather than a small welcome dialog),
# and restores it with ShowWindow. It accepts no URL and writes no log.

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
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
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
  [void][DdnRaiseWindow]::GetWindowRect($handle, [ref]$rect)
  $area = ([math]::Max(0, $rect.Right - $rect.Left)) * ([math]::Max(0, $rect.Bottom - $rect.Top))
  if ($area -le 0) { return $true }
  $windows.Add([pscustomobject]@{ Handle = $handle; Area = $area })
  return $true
}
[void][DdnRaiseWindow]::EnumWindows($callback, [IntPtr]::Zero)

$target = $windows | Sort-Object -Property Area -Descending | Select-Object -First 1
if ($null -eq $target) { exit 2 }
[void][DdnRaiseWindow]::ShowWindow($target.Handle, 9)
[void][DdnRaiseWindow]::SetForegroundWindow($target.Handle)
if (-not [DdnRaiseWindow]::IsWindowVisible($target.Handle)) { exit 3 }
exit 0
