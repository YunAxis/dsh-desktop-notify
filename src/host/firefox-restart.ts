// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Best-effort Firefox restart after writing `user.js`.
 *
 * A preference change is only read when a Firefox process starts. Closing a
 * subset of windows leaves the old process running, and a later launch can be
 * absorbed by that process without reading `user.js`. The helper therefore
 * closes the target profile's windows with `WM_CLOSE`, waits for that profile's
 * processes to exit, and only then relaunches the profile with `-new-instance`.
 * It never force-kills a process, and never closes a window whose command line
 * cannot be proven to belong to the target profile: other profiles (or a Beta /
 * Developer install) might be holding unsaved work. If a window refuses to close
 * (a save prompt, a modal), a target process stays alive, or the owning command
 * line cannot be read, the caller gets a failure and must ask the user to close
 * Firefox manually.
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
import { existsSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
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

/** The profile a restart must target; the executable is relaunched with it. */
export interface FirefoxRestartTarget {
  /** Absolute profile directory, as resolved by the preference manager. */
  readonly path: string
  /** Profile name from `profiles.ini`, used to match `-P <name>`. */
  readonly name: string
  /** Whether this is Firefox's default profile (a process without `-profile`). */
  readonly default: boolean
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
$TargetPath = $env:DDN_FF_PROFILE
$TargetName = $env:DDN_FF_NAME
$TargetDefault = ($env:DDN_FF_DEFAULT -eq '1')
if ([string]::IsNullOrWhiteSpace($TargetPath) -or -not [System.IO.Path]::IsPathRooted($TargetPath)) {
  Write-Output 'DDN {"status":"close-unknown"}'
  exit 5
}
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
    public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
}
'@
$windows = New-Object System.Collections.Generic.List[object]
$callback = [DdnFirefoxWindows+EnumWindowsProc] {
  param($hWnd, $lParam)
  if ([DdnFirefoxWindows]::IsWindowVisible($hWnd)) {
    $name = New-Object System.Text.StringBuilder 256
    [void][DdnFirefoxWindows]::GetClassName($hWnd, $name, $name.Capacity)
    if ($name.ToString() -eq 'MozillaWindowClass') {
      [uint32]$owner = 0
      [void][DdnFirefoxWindows]::GetWindowThreadProcessId($hWnd, [ref]$owner)
      [void]$windows.Add([pscustomobject]@{ Handle = $hWnd; Owner = [int]$owner })
    }
  }
  return $true
}
[void][DdnFirefoxWindows]::EnumWindows($callback, [IntPtr]::Zero)
# A window class is not a process identity, and a profile is not a process
# either. Read every firefox.exe command line, classify the profile it loaded,
# and close only windows whose process belongs to the requested profile.
try {
  $processes = @(Get-CimInstance Win32_Process -Filter "Name = 'firefox.exe'" -ErrorAction Stop)
} catch {
  Write-Output 'DDN {"status":"close-unknown"}'
  exit 5
}
$targetPids = New-Object System.Collections.Generic.List[int]
$exe = $null
foreach ($process in $processes) {
  $commandLine = $process.CommandLine
  if ([string]::IsNullOrWhiteSpace($commandLine)) {
    # Without a command line the profile is unknown; closing would be a guess.
    Write-Output 'DDN {"status":"close-unknown"}'
    exit 5
  }
  $profile = [regex]::Match($commandLine, '(?i)(?:^|\\s)-{1,2}profile(?:\\s+|=)(?:"([^"]+)"|(\\S+))')
  $named = [regex]::Match($commandLine, '(?i)(?:^|\\s)-P(?:\\s+|=)(?:"([^"]+)"|(\\S+))')
  $isTarget = $false
  if ($profile.Success) {
    $value = if ($profile.Groups[1].Success) { $profile.Groups[1].Value } else { $profile.Groups[2].Value }
    if (-not [System.IO.Path]::IsPathRooted($value)) {
      Write-Output 'DDN {"status":"close-unknown"}'
      exit 5
    }
    $isTarget = [string]::Equals([System.IO.Path]::GetFullPath($value), [System.IO.Path]::GetFullPath($TargetPath), 'OrdinalIgnoreCase')
  } elseif ($named.Success) {
    $value = if ($named.Groups[1].Success) { $named.Groups[1].Value } else { $named.Groups[2].Value }
    $isTarget = [string]::Equals($value, $TargetName, 'OrdinalIgnoreCase')
  } else {
    $isTarget = $TargetDefault
  }
  if (-not $isTarget) { continue }
  $path = $process.ExecutablePath
  if ([string]::IsNullOrWhiteSpace($path)) {
    Write-Output 'DDN {"status":"close-unknown"}'
    exit 5
  }
  if (-not [System.IO.Path]::IsPathRooted($path)) {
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
  [void]$targetPids.Add([int]$process.ProcessId)
}
if ($targetPids.Count -eq 0) { Write-Output 'DDN {"status":"no-window"}'; exit 2 }
$targetWindows = @($windows | Where-Object { $targetPids -contains $_.Owner })
if ($targetWindows.Count -eq 0) {
  # Background processes hold the profile lock; WM_CLOSE cannot reach them.
  Write-Output 'DDN {"status":"still-running"}'
  exit 4
}
$posted = 0
foreach ($window in $targetWindows) {
  if ([DdnFirefoxWindows]::PostMessage($window.Handle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) {
    $posted += 1
  }
}
if ($posted -eq 0) { Write-Output 'DDN {"status":"close-failed"}'; exit 3 }
# Wait for the target profile's processes only; other profiles keep running.
$deadline = (Get-Date).AddSeconds(15)
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 250
  $alive = @($targetPids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
  if ($alive.Count -eq 0) { break }
}
$alive = @($targetPids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
if ($alive.Count -gt 0) {
  Write-Output 'DDN {"status":"still-running"}'
  exit 4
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

async function closeAndGetExecutable(target: FirefoxRestartTarget): Promise<ScriptResult> {
  try {
    const { stdout } = await run(
      windowsPowerShellPath(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCRIPT],
      {
        timeout: 25_000,
        windowsHide: true,
        env: {
          ...process.env,
          DDN_FF_PROFILE: target.path,
          DDN_FF_NAME: target.name,
          DDN_FF_DEFAULT: target.default ? '1' : '0',
        },
      },
    )
    return parseRestartOutput(stdout) ?? { status: 'close-failed' }
  } catch (error) {
    // execFile rejects for a non-zero exit; the helper still printed the
    // reason on stdout, so parse it before falling back to spawn-failed.
    const stdout = (error as { stdout?: unknown }).stdout
    const parsed = typeof stdout === 'string' ? parseRestartOutput(stdout) : null
    return parsed ?? { status: 'close-failed' }
  }
}

async function launchFirefox(
  exe: string,
  profilePath: string,
  reopenUrl?: string,
): Promise<boolean> {
  // The PowerShell step already proved this is a running firefox.exe; the
  // check is repeated here because the path crosses a process boundary.
  if (!isAbsolute(exe)) return false
  if (basename(exe).toLowerCase() !== 'firefox.exe') return false
  if (!existsSync(exe)) return false
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(exe, firefoxLaunchArgs(profilePath, reopenUrl), {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      })
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error('spawn timeout'))
      }, 5_000)
      timer.unref?.()
      child.once('spawn', () => {
        clearTimeout(timer)
        child.unref()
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
  const closed = await closeAndGetExecutable(target)
  if (closed.status !== 'closed' || closed.exe === undefined) {
    return { ok: false, reason: closed.status === 'closed' ? 'no-exe' : closed.status }
  }
  const launched = await launchFirefox(closed.exe, target.path, reopenUrl)
  return launched ? { ok: true } : { ok: false, reason: 'spawn-failed' }
}
