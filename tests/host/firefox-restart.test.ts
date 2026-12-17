// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  firefoxLaunchArgs,
  parseRestartOutput,
  restartFirefox,
  WINDOWS_SCRIPT,
} from '../../src/host/firefox-restart.ts'

const fake = vi.hoisted(() => ({ close: vi.fn(), spawn: vi.fn(), stat: vi.fn() }))
vi.mock('node:child_process', () => ({
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: fake.close }),
  spawn: fake.spawn,
}))
vi.mock('node:fs', () => ({ statSync: fake.stat }))

const target = { path: 'C:\\Profiles\\A B' }
const exe = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe'
const entry = 'https://dsh.example.test/'

function closed(executable = exe): { stdout: string } {
  return { stdout: `DDN ${JSON.stringify({ status: 'closed', exe: executable })}` }
}

class FirefoxChild extends EventEmitter {
  readonly kill = vi.fn()
  readonly unref = vi.fn()
}

beforeEach(() => {
  fake.close.mockReset()
  fake.spawn.mockReset()
  fake.stat.mockReset().mockReturnValue({ isFile: () => true })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('restartFirefox', () => {
  it('reports unsupported platforms without spawning a process', async () => {
    await expect(restartFirefox(target, undefined, 'linux')).resolves.toEqual({
      ok: false,
      reason: 'unsupported',
    })
    await expect(restartFirefox(target, undefined, 'darwin')).resolves.toEqual({
      ok: false,
      reason: 'unsupported',
    })
    expect(fake.close).not.toHaveBeenCalled()
    expect(fake.spawn).not.toHaveBeenCalled()
  })

  it('relaunches the verified Firefox executable directly with one DSH entry', async () => {
    const child = new FirefoxChild()
    fake.close.mockResolvedValueOnce(closed())
    fake.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => child.emit('spawn'))
      return child
    })
    await expect(restartFirefox(target, entry, 'win32')).resolves.toEqual({ ok: true })
    expect(fake.close).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCRIPT],
      { timeout: 25_000, windowsHide: true },
    )
    expect(fake.stat).toHaveBeenCalledExactlyOnceWith(exe)
    expect(fake.spawn).toHaveBeenCalledExactlyOnceWith(
      exe,
      ['-new-instance', '-profile', target.path, '-new-tab', entry],
      { detached: true, stdio: 'ignore', windowsHide: false },
    )
    expect(child.unref).toHaveBeenCalledOnce()
  })

  it.each(['close-unknown', 'close-failed', 'still-running'])(
    'does not relaunch when the helper returns %s',
    async (status) => {
      const cause = Object.assign(new Error('Helper exit'), {
        stdout: `DDN ${JSON.stringify({ status })}`,
      })
      fake.close.mockRejectedValueOnce(cause)
      await expect(restartFirefox(target, entry, 'win32')).resolves.toEqual({
        ok: false,
        reason: status,
      })
      expect(fake.spawn).not.toHaveBeenCalled()
    },
  )

  it('requires the close helper to complete successfully even with a success trailer', async () => {
    fake.close.mockRejectedValueOnce(Object.assign(new Error('Helper timed out'), closed()))
    await expect(restartFirefox(target, entry, 'win32')).resolves.toEqual({
      ok: false,
      reason: 'close-failed',
    })
    expect(fake.spawn).not.toHaveBeenCalled()
  })

  it.each(['firefox.exe', 'C:firefox.exe', '\\firefox.exe', 'C:\\Browser\\msedge.exe'])(
    'refuses executable path %s without a default-browser fallback',
    async (path) => {
      fake.close.mockResolvedValueOnce(closed(path))
      await expect(restartFirefox(target, entry, 'win32')).resolves.toEqual({
        ok: false,
        reason: 'spawn-failed',
      })
      expect(fake.stat).not.toHaveBeenCalled()
      expect(fake.spawn).not.toHaveBeenCalled()
    },
  )

  it('refuses to relaunch if the verified executable is no longer a file', async () => {
    fake.close.mockResolvedValueOnce(closed())
    fake.stat.mockReturnValueOnce({ isFile: () => false })
    await expect(restartFirefox(target, entry, 'win32')).resolves.toEqual({
      ok: false,
      reason: 'spawn-failed',
    })
    expect(fake.stat).toHaveBeenCalledExactlyOnceWith(exe)
    expect(fake.spawn).not.toHaveBeenCalled()
  })

  it('times out without terminating a Firefox child', async () => {
    vi.useFakeTimers()
    const child = new FirefoxChild()
    fake.close.mockResolvedValueOnce(closed())
    fake.spawn.mockReturnValueOnce(child)
    const result = restartFirefox(target, entry, 'win32')
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(result).resolves.toEqual({ ok: false, reason: 'spawn-failed' })
    expect(fake.spawn).toHaveBeenCalledOnce()
    expect(child.kill).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('parses the helper trailer even when PowerShell exits non-zero', () => {
    expect(parseRestartOutput('noise\nDDN {"status":"no-window"}\n')).toEqual({
      status: 'no-window',
    })
    expect(parseRestartOutput('DDN {"status":"still-running"}')).toEqual({
      status: 'still-running',
    })
    expect(parseRestartOutput('DDN {"status":"close-unknown"}')).toEqual({
      status: 'close-unknown',
    })
    expect(
      parseRestartOutput('DDN {"status":"closed","exe":"C:\\\\Firefox\\\\firefox.exe"}'),
    ).toEqual({
      status: 'closed',
      exe: 'C:\\Firefox\\firefox.exe',
    })
    expect(parseRestartOutput('DDN {"status":"closed"}')).toEqual({ status: 'no-exe' })
    expect(parseRestartOutput('garbage')).toBeNull()
  })

  it('restricts WM_CLOSE to Firefox-owned top-level window candidates with unchanged ownership', () => {
    expect(WINDOWS_SCRIPT).toContain('EnumWindows')
    expect(WINDOWS_SCRIPT).toContain('IsWindowVisible')
    expect(WINDOWS_SCRIPT).toContain('MozillaWindowClass')
    expect(WINDOWS_SCRIPT).toContain('$windows | Where-Object { $firefoxPids -contains $_.Owner }')
    expect(WINDOWS_SCRIPT).toContain('GetWindowThreadProcessId(hWnd, out owner)')
    expect(WINDOWS_SCRIPT).toMatch(
      /thread != 0 && thread == threadId && owner == processId\s*&& PostMessage\(hWnd, 0x0010,/,
    )
    expect(WINDOWS_SCRIPT).not.toMatch(/CloseMainWindow|Stop-Process|taskkill|\.Kill\(/i)
  })

  it('proves executable paths for all Firefox processes, not only the target profile', () => {
    expect(WINDOWS_SCRIPT).toContain(`Get-CimInstance Win32_Process -Filter "Name = 'firefox.exe'"`)
    expect(WINDOWS_SCRIPT).toContain("GetFileName($path) -ne 'firefox.exe'")
    expect(WINDOWS_SCRIPT).toContain('GetPathRoot($path).Length -lt 3')
    expect(WINDOWS_SCRIPT).toContain('Test-Path -LiteralPath $path -PathType Leaf')
    expect(WINDOWS_SCRIPT).not.toMatch(
      /CommandLine|TargetDefault|\$env:DDN_FF_PROFILE|\$targetPids/,
    )
  })

  it('fails before closing windows if a process has an unknown or different executable path', () => {
    const close = WINDOWS_SCRIPT.indexOf('[DdnFirefoxWindows]::RequestClose(')
    const unknown = WINDOWS_SCRIPT.indexOf('if ([string]::IsNullOrWhiteSpace($path))')
    const mixed = WINDOWS_SCRIPT.indexOf('($exe -ne $path)')
    expect(close).toBeGreaterThan(0)
    expect(unknown).toBeGreaterThan(0)
    expect(mixed).toBeGreaterThan(0)
    expect(unknown).toBeLessThan(close)
    expect(mixed).toBeLessThan(close)
    expect(WINDOWS_SCRIPT).toContain('close-unknown')
  })

  it('waits on Firefox process exits with one deadline and checks again before success', () => {
    expect(WINDOWS_SCRIPT).toContain("GetProcessesByName('firefox')")
    expect(WINDOWS_SCRIPT).toContain('WaitForExit($remainingMs)')
    expect(WINDOWS_SCRIPT).toContain('15000 - [int]$elapsed.ElapsedMilliseconds')
    expect(WINDOWS_SCRIPT).toContain("GetProcessesByName('firefox').Length -gt 0")
    expect(WINDOWS_SCRIPT).toContain('still-running')
    expect(WINDOWS_SCRIPT).not.toContain('Start-Sleep')
  })

  it('passes a new instance, profile, and reopen URL as separate argv entries', () => {
    expect(firefoxLaunchArgs('C:\\profiles\\A B\\profile', 'https://example.test/?a=1')).toEqual([
      '-new-instance',
      '-profile',
      'C:\\profiles\\A B\\profile',
      '-new-tab',
      'https://example.test/?a=1',
    ])
    expect(firefoxLaunchArgs('/tmp/profile')).toEqual(['-new-instance', '-profile', '/tmp/profile'])
  })
})
