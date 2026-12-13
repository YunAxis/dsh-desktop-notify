// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it } from 'vitest'
import {
  firefoxLaunchArgs,
  parseRestartOutput,
  restartFirefox,
  WINDOWS_SCRIPT,
} from '../../src/host/firefox-restart.ts'

const target = { path: '/tmp/profile', name: 'default', default: true }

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

  it('enumerates Firefox windows instead of picking one main window', () => {
    expect(WINDOWS_SCRIPT).toContain('EnumWindows')
    expect(WINDOWS_SCRIPT).toContain('MozillaWindowClass')
    expect(WINDOWS_SCRIPT).toContain('PostMessage')
    expect(WINDOWS_SCRIPT).not.toContain('Select-Object -First 1')
    expect(WINDOWS_SCRIPT).not.toContain('CloseMainWindow')
  })

  it('classifies each firefox.exe command line against the target profile', () => {
    // A window class is not a process identity, and a profile is not a process
    // either: only processes proven to load the target profile may be closed.
    expect(WINDOWS_SCRIPT).toContain('Win32_Process')
    expect(WINDOWS_SCRIPT).toContain('CommandLine')
    expect(WINDOWS_SCRIPT).toContain('-{1,2}profile')
    expect(WINDOWS_SCRIPT).toContain('TargetDefault')
    expect(WINDOWS_SCRIPT).toContain("GetFileName($path) -ne 'firefox.exe'")
    expect(WINDOWS_SCRIPT).toContain('IsPathRooted($path)')
    expect(WINDOWS_SCRIPT).toContain('Test-Path -LiteralPath $path -PathType Leaf')
    expect(WINDOWS_SCRIPT).not.toContain('Get-Process -Name firefox')
  })

  it('fails closed when the owning profile cannot be proven', () => {
    expect(WINDOWS_SCRIPT).toContain('close-unknown')
    expect(WINDOWS_SCRIPT).toContain('Write-Output')
    // An unknown command line or path must not close any window.
    expect(WINDOWS_SCRIPT).toContain('if ([string]::IsNullOrWhiteSpace($commandLine))')
  })

  it('waits for the target profile processes before relaunching', () => {
    expect(WINDOWS_SCRIPT).toContain('$targetPids')
    expect(WINDOWS_SCRIPT).toContain('still-running')
    expect(WINDOWS_SCRIPT).not.toContain('Get-Process -Name firefox -ErrorAction SilentlyContinue')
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
