// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { type ChildProcess, execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Launcher } from '../../src/host/launcher.ts'
import { windowsPowerShellPath } from '../../src/host/native/system-paths.ts'
import { POWERSHELL_FLAGS } from '../../src/host/native/win32-toast-config.ts'
import { createWin32WindowRaiser } from '../../src/host/native/win32-window.ts'
import { createWindowRaiser } from '../../src/host/window-raise.ts'

const SCRIPT = 'C:\\Program Files\\DDN\\assets\\raise-window.ps1'

function child(): ChildProcess {
  const emitter = new EventEmitter() as ChildProcess
  emitter.kill = vi.fn(() => true) as unknown as ChildProcess['kill']
  return emitter
}

afterEach(() => {
  vi.useRealTimers()
})

describe('createWin32WindowRaiser', () => {
  it('runs the fixed PowerShell helper for the parent process', async () => {
    const fake = child()
    const spawn = vi.fn(() => fake)
    const raise = createWin32WindowRaiser({
      scriptPath: SCRIPT,
      parentPid: 4242,
      spawn,
      scriptExists: () => true,
    })
    const pending = raise()
    fake.emit('exit', 0)
    await expect(pending).resolves.toEqual({ ok: true })
    expect(spawn).toHaveBeenCalledWith(
      windowsPowerShellPath(),
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        SCRIPT,
        '-ParentPid',
        '4242',
      ],
      { stdio: 'ignore', windowsHide: true },
    )
  })

  it('reports a non-zero helper exit without details', async () => {
    const fake = child()
    const raise = createWin32WindowRaiser({
      scriptPath: SCRIPT,
      parentPid: 1,
      spawn: () => fake,
      scriptExists: () => true,
    })
    const pending = raise()
    fake.emit('exit', 2)
    await expect(pending).resolves.toEqual({ ok: false, reason: 'exit' })
  })

  it('kills a helper that does not exit in time', async () => {
    vi.useFakeTimers()
    const fake = child()
    const raise = createWin32WindowRaiser({
      scriptPath: SCRIPT,
      parentPid: 1,
      timeoutMs: 100,
      spawn: () => fake,
      scriptExists: () => true,
    })
    const pending = raise()
    await vi.advanceTimersByTimeAsync(101)
    await expect(pending).resolves.toEqual({ ok: false, reason: 'timeout' })
    expect(fake.kill).toHaveBeenCalled()
  })

  it('reports a child error without throwing', async () => {
    const fake = child()
    const raise = createWin32WindowRaiser({
      scriptPath: SCRIPT,
      parentPid: 1,
      spawn: () => fake,
      scriptExists: () => true,
    })
    const pending = raise()
    fake.emit('error', new Error('blocked'))
    await expect(pending).resolves.toEqual({ ok: false, reason: 'spawn-failed' })
  })

  it('keeps one helper in flight for concurrent callers', async () => {
    const fake = child()
    const spawn = vi.fn(() => fake)
    const raise = createWin32WindowRaiser({
      scriptPath: SCRIPT,
      parentPid: 1,
      spawn,
      scriptExists: () => true,
    })
    const first = raise()
    const second = raise()
    expect(spawn).toHaveBeenCalledTimes(1)
    fake.emit('exit', 0)
    await expect(Promise.all([first, second])).resolves.toEqual([{ ok: true }, { ok: true }])
  })

  it('turns a spawn failure into a value', async () => {
    const raise = createWin32WindowRaiser({
      scriptPath: SCRIPT,
      scriptExists: () => true,
      spawn: () => {
        throw new Error('blocked')
      },
    })
    await expect(raise()).resolves.toEqual({ ok: false, reason: 'spawn-failed' })
  })
})

describe('createWindowRaiser', () => {
  it('uses the shell entrance on a non-Windows host', async () => {
    const launcher = {
      open: vi.fn(async () => ({ ok: true as const })),
    } as unknown as Launcher
    const raiser = createWindowRaiser({ platform: 'darwin', launcher, scriptPath: SCRIPT })
    await expect(raiser.raise()).resolves.toEqual({ ok: true })
    expect(launcher.open).toHaveBeenCalledWith('dsh://open')
  })

  it('falls back to the shell entrance when the Windows helper fails', async () => {
    const launcher = { open: vi.fn(async () => ({ ok: true as const })) } as unknown as Launcher
    const raiser = createWindowRaiser({
      platform: 'win32',
      launcher,
      scriptPath: 'C:\\missing.ps1',
      spawn: () => child(),
      scriptExists: () => false,
    })
    await expect(raiser.raise()).resolves.toEqual({ ok: true })
    expect(launcher.open).toHaveBeenCalledWith('dsh://open')
  })

  it('tries dsh://open once when Windows leaves another process in front', async () => {
    const fake = child()
    const launcher = { open: vi.fn(async () => ({ ok: true as const })) } as unknown as Launcher
    const raiser = createWindowRaiser({
      platform: 'win32',
      launcher,
      scriptPath: SCRIPT,
      spawn: () => fake,
      scriptExists: () => true,
    })
    const pending = raiser.raise()
    fake.emit('exit', 3)
    await expect(pending).resolves.toEqual({ ok: true })
    expect(launcher.open).toHaveBeenCalledExactlyOnceWith('dsh://open')
  })

  it('does not call the Windows helper when the script path is empty', async () => {
    const spawn = vi.fn()
    const raiser = createWindowRaiser({
      platform: 'win32',
      launcher: {
        open: vi.fn(async () => ({ ok: false as const, reason: 'exit' })),
      } as unknown as Launcher,
      scriptPath: '',
      spawn,
    })
    await expect(raiser.raise()).resolves.toEqual({ ok: false, reason: 'helper-missing' })
    expect(spawn).not.toHaveBeenCalled()
  })
})

describe('raise helper asset', () => {
  it('contains the fixed parent-pid and visibility contract', async () => {
    const script = await readFile(new URL('../../assets/raise-window.ps1', import.meta.url), 'utf8')
    expect(script).toContain('ParentPid')
    expect(script).toContain('Chrome_WidgetWin_1')
    expect(script).toContain('IsWindowVisible')
    expect(script).toContain('exit 3')
  })

  it.skipIf(process.platform !== 'win32')(
    'raises the largest workspace without unnecessary restores and checks actual foreground ownership',
    async () => {
      // Run the whole helper with an in-memory workspace and smaller welcome window.
      // Normal, maximized and fullscreen windows are all visible and non-iconic.
      const fixture = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Text;
public class DdnRaiseWindow {
  public static bool Visible, Iconic;
  public static string Mode;
  static int reads;
  public struct RECT { public int Left, Top, Right, Bottom; }
  public static bool EnumWindows(Func<IntPtr, IntPtr, bool> f, IntPtr l) {
    return f(new IntPtr(2), l) && f(new IntPtr(1), l);
  }
  public static void GetWindowThreadProcessId(IntPtr h, out uint pid) { pid = h.ToInt32() == 4 ? 99u : 42u; }
  public static void GetClassName(IntPtr h, StringBuilder s, int n) { s.Append("Chrome_WidgetWin_1"); }
  public static bool GetWindowRect(IntPtr h, out RECT r) {
    r = h.ToInt32() == 2 ? new RECT { Right = 360, Bottom = 240 } :
        Iconic ? new RECT { Right = 160, Bottom = 30 } : new RECT { Right = 800, Bottom = 600 };
    return true;
  }
  public static bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p) {
    p.rcNormalPosition = new RECT { Right = 800, Bottom = 600 }; return true;
  }
  public struct WINDOWPLACEMENT { public int length; public RECT rcNormalPosition; }
  public static bool IsWindowVisible(IntPtr h) { return h.ToInt32() != 1 || Visible; }
  public static bool IsIconic(IntPtr h) { return h.ToInt32() == 1 && Iconic; }
  public static void ShowWindow(IntPtr h, int cmd) {
    Console.Write(cmd + " ");
    Visible = true;
    if (cmd == 9) Iconic = false;
  }
  public static bool SetForegroundWindow(IntPtr h) {
    Console.WriteLine(h.ToInt32() == 1 ? "focus" : "wrong target"); reads = 0; return Mode != "denied";
  }
  public static IntPtr GetForegroundWindow() {
    if (Mode == "denied" || Mode == "other") return new IntPtr(4);
    if (Mode == "none" || (Mode == "delayed" && reads++ == 0)) return IntPtr.Zero;
    return new IntPtr(Mode == "dialog" ? 3 : 1);
  }
}
'@
function Add-Type {} # Keep the fake binding when the helper loads.
foreach ($state in 'visible', 'minimized', 'hidden', 'hidden-minimized') {
  [DdnRaiseWindow]::Visible = $state -notlike 'hidden*'
  [DdnRaiseWindow]::Iconic = $state -like '*minimized'
  foreach ($click in 1, 2) {
    [Console]::Write("$state #$click ")
    & .\assets\raise-window.ps1 -ParentPid 42
    if ($LASTEXITCODE -ne 0) { throw "Failed to raise $state on click $click" }
  }
}
foreach ($mode in 'denied', 'other', 'none', 'dialog', 'delayed') {
  [DdnRaiseWindow]::Mode = $mode
  & .\assets\raise-window.ps1 -ParentPid 42
  [Console]::WriteLine("$mode $LASTEXITCODE")
}
exit 0`
      const { stdout } = await promisify(execFile)(
        windowsPowerShellPath(),
        [...POWERSHELL_FLAGS, '-Command', fixture],
        { cwd: new URL('../../', import.meta.url), windowsHide: true, timeout: 8_000 },
      )
      expect(stdout.trim().split(/\r?\n/)).toEqual([
        'visible #1 focus',
        'visible #2 focus',
        'minimized #1 9 focus',
        'minimized #2 focus',
        'hidden #1 5 focus',
        'hidden #2 focus',
        'hidden-minimized #1 9 focus',
        'hidden-minimized #2 focus',
        'focus',
        'denied 3',
        'focus',
        'other 3',
        'focus',
        'none 3',
        'focus',
        'dialog 0',
        'focus',
        'delayed 0',
      ])
    },
    10_000,
  )
})
