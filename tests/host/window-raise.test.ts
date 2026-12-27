// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Launcher } from '../../src/host/launcher.ts'
import { windowsPowerShellPath } from '../../src/host/native/system-paths.ts'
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
  it('preserves the launcher result when the shell may already have opened', async () => {
    const raiser = createWindowRaiser({
      platform: 'linux',
      launcher: { open: async () => ({ ok: false, reason: 'timeout' }) },
      scriptPath: SCRIPT,
    })
    await expect(raiser.raise()).resolves.toMatchObject({ ok: false, reason: 'timeout' })
  })

  it('preserves a Windows helper failure after spawn when the fallback never starts', async () => {
    const fake = child()
    const raiser = createWindowRaiser({
      platform: 'win32',
      launcher: { open: async () => ({ ok: false, reason: 'spawn-failed' }) },
      scriptPath: SCRIPT,
      scriptExists: () => true,
      spawn: () => fake,
    })
    const result = raiser.raise()
    fake.emit('spawn')
    fake.emit('error', new Error('interrupted'))
    await expect(result).resolves.toMatchObject({ ok: false, reason: 'launch-error' })
  })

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
    // The missing helper did not run, but the shell fallback did start.
    await expect(raiser.raise()).resolves.toEqual({ ok: false, reason: 'exit' })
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
})
