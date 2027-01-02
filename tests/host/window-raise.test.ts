// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { type ChildProcess, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Launcher } from '../../src/host/launcher.ts'
import { windowsPowerShellPath } from '../../src/host/native/system-paths.ts'
import { createWin32WindowRaiser } from '../../src/host/native/win32-window.ts'
import { createWindowRaiser } from '../../src/host/window-raise.ts'

const SCRIPT = 'C:\\Program Files\\DDN\\assets\\raise-window.ps1'

function child(): ChildProcess {
  const emitter = new EventEmitter() as ChildProcess
  emitter.kill = vi.fn(() => true) as unknown as ChildProcess['kill']
  emitter.unref = vi.fn()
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
    expect(fake.unref).toHaveBeenCalledOnce()
    expect(() => fake.emit('error', new Error('late error'))).not.toThrow()
    expect(() => fake.emit('error', new Error('late kill error'))).not.toThrow()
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

  it('never merges a read-only check with an activation request', async () => {
    const read = child()
    const show = child()
    const spawn = vi.fn().mockReturnValueOnce(read).mockReturnValueOnce(show)
    const raise = createWin32WindowRaiser({
      scriptPath: SCRIPT,
      parentPid: 1,
      spawn,
      scriptExists: () => true,
    })
    const first = raise(true)
    const second = raise()
    read.emit('exit', 4)
    show.emit('exit', 0)
    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: false, reason: 'foreground-unconfirmed' },
      { ok: true },
    ])
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it('allows Windows PowerShell to finish a cold start beyond two seconds', async () => {
    vi.useFakeTimers()
    const fake = child()
    const raise = createWin32WindowRaiser({
      scriptPath: SCRIPT,
      parentPid: 1,
      spawn: () => fake,
      scriptExists: () => true,
    })
    const result = raise()
    await vi.advanceTimersByTimeAsync(2500)
    fake.emit('exit', 0)
    await expect(result).resolves.toEqual({ ok: true })
    expect(fake.kill).not.toHaveBeenCalled()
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
  it.each([0, 4])(
    'shares the entire fallback and verifies the actual foreground (exit %i)',
    async (verified) => {
      const open = vi.fn(async () => ({ ok: true as const }))
      const spawn = vi.fn((_command: string, args: readonly string[]) => {
        const fake = child()
        queueMicrotask(() => fake.emit('exit', args.includes('-VerifyOnly') ? verified : 4))
        return fake
      })
      const raiser = createWindowRaiser({
        platform: 'win32',
        launcher: { open },
        spawn,
        scriptPath: SCRIPT,
        parentPid: 1234,
        scriptExists: () => true,
      })
      const both = await Promise.all([raiser.raise(), raiser.raise()])
      expect(open).toHaveBeenCalledExactlyOnceWith('dsh://open')
      expect(spawn).toHaveBeenCalledTimes(2)
      expect(spawn.mock.calls[1]?.[1].slice(-3)).toEqual(['-ParentPid', '1234', '-VerifyOnly'])
      const expected =
        verified === 0 ? { ok: true } : { ok: false, reason: 'foreground-unconfirmed' }
      expect(both).toEqual([expected, expected])
      expect(raiser.last).toEqual({
        path: 'shell',
        result: verified === 0 ? 'foreground' : 'unconfirmed',
        atMs: expect.any(Number),
      })
    },
  )

  it.each([false, true])(
    'rechecks permission before fallback (second authorized caller %s)',
    async (another) => {
      let allowed = true
      const primary = child()
      const open = vi.fn(async () => ({ ok: false as const, reason: 'spawn-failed' as const }))
      const raiser = createWindowRaiser({
        platform: 'win32',
        launcher: { open },
        scriptPath: SCRIPT,
        scriptExists: () => true,
        spawn: () => primary,
      })
      const pending = raiser.raise(() => allowed)
      if (another) expect(raiser.raise(() => true)).toBe(pending)
      allowed = false
      primary.emit('exit', 4)
      await pending
      expect(open).toHaveBeenCalledTimes(another ? 1 : 0)
      const denied = await raiser.raise(() => false)
      expect(denied.ok).toBe(false)
      expect(open).toHaveBeenCalledTimes(another ? 1 : 0)
    },
  )

  it('cancels a pending restore on unload without starting the shell later', async () => {
    const fake = child()
    const open = vi.fn(async () => ({ ok: true as const }))
    const controller = new AbortController()
    const raiser = createWindowRaiser({
      platform: 'win32',
      launcher: { open },
      scriptPath: SCRIPT,
      scriptExists: () => true,
      spawn: () => fake,
      signal: controller.signal,
    })
    const result = raiser.raise()
    controller.abort()
    fake.emit('exit', 4)
    expect((await result).ok).toBe(false)
    expect(fake.kill).toHaveBeenCalledOnce()
    expect(open).not.toHaveBeenCalled()
  })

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

  it('never certifies foreground from a successful shell launch alone', async () => {
    const launcher = { open: vi.fn(async () => ({ ok: true as const })) } as unknown as Launcher
    const raiser = createWindowRaiser({
      platform: 'win32',
      launcher,
      scriptPath: 'C:\\missing.ps1',
      spawn: () => child(),
      scriptExists: () => false,
    })
    await expect(raiser.raise()).resolves.toEqual({ ok: false, reason: 'foreground-unconfirmed' })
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
  // This read-only check includes PowerShell startup and C# compilation.
  // The interactive launch deadline is tested separately with a fake clock.
  const smokeTimeoutMs = 30_000
  it.skipIf(process.platform !== 'win32')(
    'runs the packaged helper read-only on Windows PowerShell',
    () => {
      const scriptPath = fileURLToPath(new URL('../../assets/raise-window.ps1', import.meta.url))
      const result = spawnSync(
        windowsPowerShellPath(),
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          scriptPath,
          '-ParentPid',
          String(process.pid),
          '-VerifyOnly',
        ],
        { windowsHide: true, timeout: smokeTimeoutMs, encoding: 'utf8' },
      )
      if (result.error) throw result.error
      expect(result.signal).toBeNull()
      expect(result.stderr).toBe('')
      expect(result.status).toBe(2)
    },
    smokeTimeoutMs + 5_000,
  )

  it('checks the restored window and its foreground owner without synthesizing user input', async () => {
    const script = await readFile(new URL('../../assets/raise-window.ps1', import.meta.url), 'utf8')
    expect(script).toContain('ParentPid')
    expect(script).toContain('Chrome_WidgetWin_1')
    expect(script).toContain('IsWindowVisible')
    expect(script).toContain('GetWindowPlacement')
    expect(script).toContain('GetForegroundWindow')
    expect(script).toContain('SendMessageTimeout')
    expect(script).toContain('IsIconic')
    expect(script).not.toMatch(/AttachThreadInput|SendInput|keybd_event|HWND_TOPMOST|ASFW_ANY/i)
  })
})
