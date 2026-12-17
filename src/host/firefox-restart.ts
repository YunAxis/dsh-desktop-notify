// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Best-effort Firefox restart after writing `user.js`.
 *
 * A preference change is only read when a Firefox process starts. A normal
 * launch does not carry `-profile` / `-P`, so an already running instance can
 * absorb the request without reading `user.js`. Closing only the windows of
 * one profile leaves other Firefox processes running, and a later launch can
 * be handed to one of them. The helper therefore closes every visible Firefox
 * window with `WM_CLOSE`, waits for all Firefox processes to exit, and only
 * then relaunches the target profile with `-new-instance` and `-profile`.
 *
 * A window class is only a candidate. Every Firefox process must report the
 * same existing absolute `firefox.exe` path before any window closes. The
 * helper rechecks the window's owning thread and process before posting and
 * never force-kills. If a window refuses to close, a Firefox process stays
 * alive, or the executable cannot be proven, the caller gets a failure and
 * must ask the user to restart Firefox manually.
 *
 * The close step runs in PowerShell because only Win32 exposes the window
 * state. The relaunch is a Node `spawn` with an argument array: a profile path
 * containing spaces must not be re-parsed as a command line.
 *
 * Windows is implemented because that is the platform where Firefox's
 * Notification Server preference matters. Other platforms report
 * `unsupported`; the preference is still written and the UI asks for a manual
 * restart.
 */

import { execFile, spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { win32 } from 'node:path'
import { promisify } from 'node:util'
import { windowsPowerShellPath } from './native/system-paths.ts'

const run = promisify(execFile)

/** Marker that separates the helper's JSON result from any PowerShell noise. */
const OUTPUT_MARKER = 'DDN '

/** What the restart helper managed to do. */
export interface FirefoxRestartResult {
  readonly ok: boolean
  readonly reason?:
    | 'no-window'
    | 'no-exe'
    | 'close-failed'
    | 'close-unknown'
    | 'still-running'
    | 'unsupported'
    | 'spawn-failed'
}

/** The profile the relaunched Firefox opens; every running Firefox is closed first. */
export interface FirefoxRestartTarget {
  /** Absolute profile directory, as resolved by the preference manager. */
  readonly path: string
}

type ScriptStatus =
  | 'closed'
  | 'no-window'
  | 'no-exe'
  | 'close-failed'
  | 'close-unknown'
  | 'still-running'

interface ScriptResult {
  readonly status: ScriptStatus
  /** Absolute executable path; present only when `status` is `closed`. */
  readonly exe?: string
}

export const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class DdnFirefoxWindows
{
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder name, int maxCount);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    // A handle can disappear or be reused between enumeration and dispatch.
    public static bool RequestClose(IntPtr hWnd, uint processId, uint threadId)
    {
        uint owner;
        uint thread = GetWindowThreadProcessId(hWnd, out owner);
        return thread != 0 && thread == threadId && owner == processId
            && PostMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero);
    }
}
'@
try {
  $processes = @(Get-CimInstance Win32_Process -Filter "Name = 'firefox.exe'" -ErrorAction Stop)
} catch {
  Write-Output 'DDN {"status":"close-unknown"}'
  exit 5
}
if ($processes.Count -eq 0) { Write-Output 'DDN {"status":"no-window"}'; exit 2 }
# A window class is not a process identity. Every owning process must prove
# its executable is an absolute, existing firefox.exe before any window closes;
# all Firefox processes are included because a normal launch does not carry
# -profile/-P and the old process would otherwise keep the old preferences.
$firefoxPids = New-Object System.Collections.Generic.List[int]
$exe = $null
foreach ($process in $processes) {
  $path = $process.ExecutablePath
  if ([string]::IsNullOrWhiteSpace($path)) {
    Write-Output 'DDN {"status":"close-unknown"}'
    exit 5
  }
  if (-not [System.IO.Path]::IsPathRooted($path) -or [System.IO.Path]::GetPathRoot($path).Length -lt 3) {
    Write-Output 'DDN {"status":"close-unknown"}'
    exit 5
  }
  if ([System.IO.Path]::GetFileName($path) -ne 'firefox.exe') {
    Write-Output 'DDN {"status":"close-unknown"}'
    exit 5
  }
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
    Write-Output 'DDN {"status":"close-unknown"}'
    exit 5
  }
  if ($null -eq $exe) { $exe = $path }
  elseif ($exe -ne $path) {
    # Different installs make the relaunch executable ambiguous.
    Write-Output 'DDN {"status":"close-unknown"}'
    exit 5
  }
  [void]$firefoxPids.Add([int]$process.ProcessId)
}
$windows = New-Object System.Collections.Generic.List[object]
$callback = [DdnFirefoxWindows+EnumWindowsProc] {
  param($hWnd, $lParam)
  if ([DdnFirefoxWindows]::IsWindowVisible($hWnd)) {
    $name = New-Object System.Text.StringBuilder 256
    [void][DdnFirefoxWindows]::GetClassName($hWnd, $name, $name.Capacity)
    if ($name.ToString() -eq 'MozillaWindowClass') {
      [uint32]$owner = 0
      $thread = [DdnFirefoxWindows]::GetWindowThreadProcessId($hWnd, [ref]$owner)
      [void]$windows.Add([pscustomobject]@{ Handle = $hWnd; Owner = [int]$owner; Thread = $thread })
    }
  }
  return $true
}
[void][DdnFirefoxWindows]::EnumWindows($callback, [IntPtr]::Zero)
$firefoxWindows = @($windows | Where-Object { $firefoxPids -contains $_.Owner })
if ($firefoxWindows.Count -eq 0) {
  # Background processes hold the profile lock; WM_CLOSE cannot reach them.
  Write-Output 'DDN {"status":"still-running"}'
  exit 4
}
$posted = 0
foreach ($window in $firefoxWindows) {
  if ([DdnFirefoxWindows]::RequestClose($window.Handle, $window.Owner, $window.Thread)) {
    $posted += 1
  }
}
if ($posted -eq 0) { Write-Output 'DDN {"status":"close-failed"}'; exit 3 }
# Wait for process exits with one deadline. The final snapshot also catches
# any Firefox process that appeared after the wait set was captured.
try {
  $elapsed = [System.Diagnostics.Stopwatch]::StartNew()
  foreach ($running in [System.Diagnostics.Process]::GetProcessesByName('firefox')) {
    $remainingMs = [Math]::Max(0, 15000 - [int]$elapsed.ElapsedMilliseconds)
    if (-not $running.WaitForExit($remainingMs)) {
      Write-Output 'DDN {"status":"still-running"}'
      exit 4
    }
  }
  if ([System.Diagnostics.Process]::GetProcessesByName('firefox').Length -gt 0) {
    Write-Output 'DDN {"status":"still-running"}'
    exit 4
  }
} catch {
  Write-Output 'DDN {"status":"close-unknown"}'
  exit 5
}
if ($null -eq $exe) { Write-Output 'DDN {"status":"no-exe"}'; exit 6 }
$payload = @{ status = 'closed'; exe = $exe } | ConvertTo-Json -Compress
Write-Output ('DDN ' + $payload)
`

/** Parse the helper's final marker line; exported for tests. */
export function parseRestartOutput(stdout: string): ScriptResult | null {
  const lines = stdout.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    if (line === undefined || !line.startsWith(OUTPUT_MARKER)) continue
    try {
      const parsed: unknown = JSON.parse(line.slice(OUTPUT_MARKER.length))
      if (typeof parsed !== 'object' || parsed === null) continue
      const status = (parsed as { status?: unknown }).status
      if (
        status === 'no-window' ||
        status === 'no-exe' ||
        status === 'close-failed' ||
        status === 'close-unknown'
      ) {
        return { status }
      }
      if (status === 'still-running') return { status }
      if (status === 'closed') {
        const exe = (parsed as { exe?: unknown }).exe
        return typeof exe === 'string' && exe.length > 0 ? { status, exe } : { status: 'no-exe' }
      }
    } catch {
      // A malformed trailer is a failed restart, not a crash.
    }
  }
  return null
}

/** Arguments for the relaunch; no shell quoting is involved. */
export function firefoxLaunchArgs(profilePath: string, reopenUrl?: string): string[] {
  return [
    '-new-instance',
    '-profile',
    profilePath,
    ...(reopenUrl === undefined ? [] : ['-new-tab', reopenUrl]),
  ]
}

async function closeAndGetExecutable(): Promise<ScriptResult> {
  try {
    const { stdout } = await run(
      windowsPowerShellPath(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCRIPT],
      {
        timeout: 25_000,
        windowsHide: true,
      },
    )
    return parseRestartOutput(stdout) ?? { status: 'close-failed' }
  } catch (error) {
    // A trailer can explain a failed exit, but cannot make it successful.
    const stdout = (error as { stdout?: unknown }).stdout
    const parsed = typeof stdout === 'string' ? parseRestartOutput(stdout) : null
    return parsed !== null && parsed.status !== 'closed' ? parsed : { status: 'close-failed' }
  }
}

async function launchFirefox(
  exe: string,
  profilePath: string,
  reopenUrl?: string,
): Promise<boolean> {
  // The path crosses a process boundary and can disappear after close.
  const { root, base } = win32.parse(exe)
  if (root.length < 3 || base.toLowerCase() !== 'firefox.exe') return false
  try {
    if (!statSync(exe).isFile()) return false
    await new Promise<void>((resolve, reject) => {
      const child = spawn(exe, firefoxLaunchArgs(profilePath, reopenUrl), {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      })
      child.unref()
      const timer = setTimeout(() => reject(new Error('spawn timeout')), 5_000)
      timer.unref?.()
      child.once('spawn', () => {
        clearTimeout(timer)
        resolve()
      })
      child.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    return true
  } catch {
    return false
  }
}

/** Restart Firefox for `target`, optionally reopening the DSH page. */
export async function restartFirefox(
  target: FirefoxRestartTarget,
  reopenUrl?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<FirefoxRestartResult> {
  if (platform !== 'win32') return { ok: false, reason: 'unsupported' }
  const closed = await closeAndGetExecutable()
  if (closed.status !== 'closed' || closed.exe === undefined) {
    return { ok: false, reason: closed.status === 'closed' ? 'no-exe' : closed.status }
  }
  const launched = await launchFirefox(closed.exe, target.path, reopenUrl)
  return launched ? { ok: true } : { ok: false, reason: 'spawn-failed' }
}
