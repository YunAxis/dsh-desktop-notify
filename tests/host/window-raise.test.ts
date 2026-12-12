// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Launcher } from '../../src/host/launcher.ts'
import { windowsPowerShellPath } from '../../src/host/native/system-paths.ts'
import { createWin32WindowRaiser } from '../../src/host/native/win32-window.ts'
import { createWindowRaiser } from '../../src/host/window-raise.ts'

const SCRIPT = 'C:\\plugin\\assets\\raise-window.ps1'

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
    const raise = createWin32WindowRaiser({ scriptPath: SCRIPT, parentPid: 4242, spawn })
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
    })
    const pending = raise()
    await vi.advanceTimersByTimeAsync(101)
    await expect(pending).resolves.toEqual({ ok: false, reason: 'timeout' })
    expect(fake.kill).toHaveBeenCalled()
  })

  it('turns a spawn failure into a value', async () => {
    const raise = createWin32WindowRaiser({
      scriptPath: SCRIPT,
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

  it('does not call the Windows helper when the script path is empty', async () => {
    const spawn = vi.fn()
    const raiser = createWindowRaiser({
      platform: 'win32',
      launcher: { open: vi.fn() } as unknown as Launcher,
      scriptPath: '',
      spawn,
    })
    await expect(raiser.raise()).resolves.toEqual({ ok: false, reason: 'helper-missing' })
    expect(spawn).not.toHaveBeenCalled()
  })
})
