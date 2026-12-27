// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type { NotificationItem } from '../../src/host/native/backend.ts'
import { windowsPowerShellPath } from '../../src/host/native/system-paths.ts'
import {
  activationPort,
  buildToastXml,
  createWin32ToastBackend,
  escapeXml,
  hasInvalidXmlCharacter,
  type ProcessOutcome,
  type ProcessRequest,
  parseRegQueryValue,
  protocolCommand,
  regAddArgs,
  registryWrites,
  regQueryArgs,
  toastLaunch,
  toastTag,
  type Win32ProcessRunner,
} from '../../src/host/native/win32-toast.ts'

vi.mock('node:fs/promises', { spy: true })

const NOW = 1_767_225_600_000
const AUMID_KEY = 'HKCU\\Software\\Classes\\AppUserModelId\\DSH'
const SCHEME_KEY = 'HKCU\\Software\\Classes\\dsh-notify'
const COMMAND_KEY = `${SCHEME_KEY}\\shell\\open\\command`
const ACTION = `dsh-notify:http://127.0.0.1:3080/dnotify/activate?t=ddnw1.${'a'.repeat(32)}`
const FAILED: ProcessOutcome = { kind: 'exit', code: 1, stdout: '' }

function item(overrides: Partial<NotificationItem> = {}): NotificationItem {
  return {
    deliveryId: 'd_0123456789abcdef',
    title: '回复已完成',
    body: '会话 A 的本轮回复已完成。',
    tag: 'ddn:d_0123456789abcdef',
    activationUrl: 'http://127.0.0.1:3080/dnotify/activate?t=ddn1.payload.signature',
    iconPath: null,
    targetKind: 'session',
    createdAtMs: NOW,
    ...overrides,
  }
}

interface FakeOs {
  readonly runner: Win32ProcessRunner
  readonly requests: ProcessRequest[]
  readonly values: Map<string, Map<string, string>>
}

interface FakeOsOptions {
  readonly toast?: ProcessOutcome
  readonly probe?: ProcessOutcome
  readonly toastSetting?: string
  readonly failAdds?: boolean
  readonly failProtocolAdds?: boolean
  /** The registry cannot attest protocol ownership. */
  readonly unverifiableOwner?: boolean
}

/**
 * Model the static PowerShell registry boundary; requests carry only a fixed
 * operation and expected command, never notification contents.
 */
function registration(
  os: FakeOs['values'],
  request: ProcessRequest,
  options: FakeOsOptions,
): ProcessOutcome {
  const plan = JSON.parse(request.stdin ?? '{}') as { operation: string; command: string | null }
  const verified = { kind: 'ok', code: 0, stdout: 'verified' } as const
  if (plan.operation === 'identity') {
    if (options.failAdds) return FAILED
    const existing = os.get(AUMID_KEY)
    if (existing && existing.get('DisplayName') !== 'DeepSeek Harness') return FAILED
    os.set(AUMID_KEY, new Map([['DisplayName', 'DeepSeek Harness']]))
    return verified
  }
  if (options.unverifiableOwner || !plan.command) return FAILED
  const current = os.get(SCHEME_KEY)
  if (current) {
    if (
      current.size !== 3 ||
      current.get('Owner') !== 'yunaxis:dsh-desktop-notify' ||
      current.get('URL Protocol') !== '' ||
      current.get('(Default)') !== 'URL:dsh-notify Protocol' ||
      os.get(COMMAND_KEY)?.get('(Default)') !== plan.command
    )
      return FAILED
    if (plan.operation === 'unregister') {
      os.delete(COMMAND_KEY)
      os.delete(SCHEME_KEY)
    }
    return verified
  }
  if (options.failProtocolAdds || plan.operation !== 'register') return FAILED
  os.set(
    SCHEME_KEY,
    new Map([
      ['(Default)', 'URL:dsh-notify Protocol'],
      ['URL Protocol', ''],
      ['Owner', 'yunaxis:dsh-desktop-notify'],
    ]),
  )
  os.set(COMMAND_KEY, new Map([['(Default)', plan.command]]))
  return verified
}

function createFakeOs(options: FakeOsOptions = {}): FakeOs {
  const values = new Map<string, Map<string, string>>()
  const requests: ProcessRequest[] = []
  const runner: Win32ProcessRunner = {
    async run(request) {
      requests.push(request)
      if (request.args.includes('-Command')) return registration(values, request, options)
      if (request.args[0] === 'query') return FAILED
      if (request.args.includes('-Probe')) {
        return options.probe ?? { kind: 'ok', code: 0, stdout: options.toastSetting ?? 'Enabled' }
      }
      // A real toast helper fails when Windows has notifications disabled.
      if (options.toastSetting !== undefined && options.toastSetting !== 'Enabled') return FAILED
      return options.toast ?? { kind: 'ok', code: 0, stdout: 'shown' }
    },
  }
  return { runner, requests, values }
}

function toastRequests(requests: readonly ProcessRequest[]): ProcessRequest[] {
  return requests.filter(
    (request) =>
      request.args[0] !== 'add' &&
      request.args[0] !== 'query' &&
      !request.args.includes('-Command'),
  )
}

function argumentAfter(request: ProcessRequest, flag: string): string | undefined {
  const index = request.args.indexOf(flag)
  return index === -1 ? undefined : request.args[index + 1]
}

describe('toast XML', () => {
  it('escapes the five XML metacharacters', () => {
    expect(escapeXml('<>&"\'')).toBe('&lt;&gt;&amp;&quot;&apos;')
  })

  it('builds a ToastGeneric document with a browser launch and escaped text', () => {
    const xml = buildToastXml({
      title: 'a & b <c> "d" \'e\'',
      body: '<script>alert(1)</script>',
      launch: 'http://127.0.0.1:3080/dnotify/click?t=x&y=1',
    })
    expect(xml.startsWith('<?xml version="1.0" encoding="utf-8"?><toast')).toBe(true)
    expect(xml).toContain('activationType="protocol"')
    expect(xml).toContain('a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;')
    expect(xml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(xml).toContain('launch="http://127.0.0.1:3080/dnotify/click?t=x&amp;y=1"')
    expect(xml).not.toContain('<script>')
  })

  it('renders a toast with no activation for a non-clickable target', () => {
    const xml = buildToastXml({ title: 'title', body: 'body', launch: null })
    expect(xml).not.toContain('activationType')
    expect(xml).not.toContain('launch=')
  })

  it('renders the app logo and the system sound', () => {
    const xml = buildToastXml({
      title: 'title',
      body: 'body',
      launch: null,
      iconSrc: 'file:///D:/Program/dsh-desktop-notify/assets/deepseek-whale.png',
    })
    expect(xml).toContain(
      '<image placement="appLogoOverride" src="file:///D:/Program/dsh-desktop-notify/assets/deepseek-whale.png"/>',
    )
    expect(xml).toContain('<audio src="ms-winsoundevent:Notification.Default"/>')
    expect(xml).not.toContain('<actions>')
  })

  it('omits the image when the delivery has none', () => {
    const xml = buildToastXml({ title: 't', body: 'b', launch: null, iconSrc: null })
    expect(xml).not.toContain('<image')
    // The system sound is always requested: there is no silent mode.
    expect(xml).toContain('<audio')
  })

  it('accepts XML whitespace and rejects other controls and lone surrogates', () => {
    expect(hasInvalidXmlCharacter('中文 😀\n\t')).toBe(false)
    expect(hasInvalidXmlCharacter('\u0000')).toBe(true)
    expect(hasInvalidXmlCharacter('\u001b')).toBe(true)
    expect(hasInvalidXmlCharacter('\u007f')).toBe(true)
    expect(hasInvalidXmlCharacter('\u009f')).toBe(true)
    expect(hasInvalidXmlCharacter('\ud800')).toBe(true)
    expect(hasInvalidXmlCharacter('\ufffe')).toBe(true)
  })
})

describe('toast launch', () => {
  it('maps a loopback activation URL to the browser click landing page', () => {
    expect(toastLaunch('http://127.0.0.1:3080/dnotify/activate?t=ddn1.a.b')).toBe(
      'http://127.0.0.1:3080/dnotify/click?t=ddn1.a.b',
    )
    expect(toastLaunch('http://127.0.0.1/dnotify/activate?t=ddn1.a.b')).toBe(
      'http://127.0.0.1/dnotify/click?t=ddn1.a.b',
    )
  })

  it('refuses a custom-scheme launch instead of wrapping it', () => {
    expect(toastLaunch('dsh-notify:http://127.0.0.1:3080/dnotify/activate?t=ddn1.a.b')).toBeNull()
  })

  it('accepts the desktop shell entrance without a browser URL', () => {
    expect(toastLaunch('dsh://open')).toBe('dsh://open')
    expect(toastLaunch('dsh://open/')).toBeNull()
  })

  it('refuses anything that is not a loopback POST activation URL', () => {
    expect(toastLaunch('')).toBeNull()
    expect(toastLaunch('https://127.0.0.1:3080/dnotify/activate?t=x')).toBeNull()
    expect(toastLaunch('http://localhost:3080/dnotify/activate?t=x')).toBeNull()
    expect(toastLaunch('http://192.0.2.1:3080/dnotify/activate?t=x')).toBeNull()
    expect(toastLaunch('http://127.0.0.1:3080/dnotify/click?t=x')).toBeNull()
    expect(toastLaunch('http://127.0.0.1:3080/dnotify/activate')).toBeNull()
    expect(toastLaunch('http://127.0.0.1:3080/dnotify/activate?t=')).toBeNull()
    expect(toastLaunch('http://127.0.0.1:3080/dnotify/activate?t=x&y=1')).toBeNull()
    expect(toastLaunch('http://127.0.0.1:3080/dnotify/activate?t=ddn1%2Ea')).toBeNull()
    expect(toastLaunch('http://127.0.0.1:3080/dnotify/activate?t=ddn1.a b')).toBeNull()
    expect(toastLaunch('http://127.0.0.1:3080/dnotify/activate?t=x#frag')).toBeNull()
    expect(toastLaunch('http://user:pw@127.0.0.1:3080/dnotify/activate?t=x')).toBeNull()
    expect(toastLaunch('http://127.0.0.1:3080/dnotify/activate?t=bad\u0000token')).toBeNull()
  })

  it('accepts the host-issued HTTPS or non-loopback origin when explicitly allowed', () => {
    const origin = 'https://dsh.example.test:3080'
    expect(toastLaunch(`${origin}/dnotify/activate?t=ddn1.payload.signature`, origin)).toBe(
      `${origin}/dnotify/click?t=ddn1.payload.signature`,
    )
    expect(
      toastLaunch('https://dsh.example.test:3080/dnotify/activate?t=x', 'https://other.example'),
    ).toBeNull()
    expect(
      toastLaunch(
        'http://dsh.example.test:3080/dnotify/activate?t=x',
        'https://dsh.example.test:3080',
      ),
    ).toBeNull()
    expect(toastLaunch('https://dsh.example.test:3080/dnotify/click?t=x', origin)).toBeNull()
  })

  it('refuses an oversized activation URL', () => {
    expect(toastLaunch(`http://127.0.0.1:3080/dnotify/activate?t=${'a'.repeat(8_200)}`)).toBeNull()
  })
})

describe('activation port', () => {
  it('reads the port the click handler will forward to', () => {
    expect(activationPort('http://127.0.0.1:3080/dnotify/activate?t=ddn1.a.b')).toBe(3080)
    expect(activationPort('http://127.0.0.1/dnotify/activate?t=ddn1.a.b')).toBe(80)
  })

  it('refuses a URL the click handler does not accept', () => {
    expect(activationPort('dsh://open')).toBeNull()
    expect(activationPort('https://127.0.0.1:3080/dnotify/activate?t=x')).toBeNull()
    expect(activationPort('http://127.0.0.1:3080/dnotify/click?t=x')).toBeNull()
    expect(activationPort('http://192.0.2.1:3080/dnotify/activate?t=x')).toBeNull()
    expect(activationPort('')).toBeNull()
  })
})

describe('toast tag', () => {
  it('keeps a delivery-format tag', () => {
    expect(toastTag('ddn:d_0123456789abcdef', 'd_0123456789abcdef')).toBe('ddn:d_0123456789abcdef')
  })

  it('falls back to the sanitized delivery id instead of arbitrary text', () => {
    expect(toastTag('bad tag', 'd_0123456789abcdef')).toBe('ddn:d_0123456789abcdef')
    expect(toastTag('', 'd_0123456789abcdef')).toBe('ddn:d_0123456789abcdef')
    expect(toastTag('bad tag', '')).toBe('')
  })
})

describe('registry plan', () => {
  const scriptPath = 'C:\\Program Files\\dsh\\assets\\notify-click.ps1'

  it('builds the fixed protocol command', () => {
    expect(protocolCommand(scriptPath)).toBe(
      `"${windowsPowerShellPath()}" -NoProfile -NonInteractive -WindowStyle Hidden ` +
        `-ExecutionPolicy Bypass -File "${scriptPath}" "%1"`,
    )
  })

  it('refuses a script path that could break the fixed command shape', () => {
    expect(protocolCommand('')).toBeNull()
    expect(protocolCommand('C:\\bad"path\\notify-click.ps1')).toBeNull()
    expect(protocolCommand('C:\\bad%path\\notify-click.ps1')).toBeNull()
  })

  it('writes the AUMID and protocol handler with fixed data', () => {
    const writes = registryWrites(scriptPath)
    expect(writes).not.toBeNull()
    const plan = writes ?? []
    expect(plan.map((write) => write.key)).toEqual([
      AUMID_KEY,
      SCHEME_KEY,
      SCHEME_KEY,
      SCHEME_KEY,
      COMMAND_KEY,
    ])
    expect(plan[0]).toEqual({
      key: AUMID_KEY,
      value: 'DisplayName',
      data: 'DeepSeek Harness',
    })
    expect(plan[1]).toEqual({ key: SCHEME_KEY, value: null, data: 'URL:dsh-notify Protocol' })
    expect(plan[2]).toEqual({ key: SCHEME_KEY, value: 'URL Protocol', data: '' })
    expect(plan[3]).toEqual({ key: SCHEME_KEY, value: 'Owner', data: 'yunaxis:dsh-desktop-notify' })
    expect(plan[4]?.data).toContain(`-File "${scriptPath}" "%1"`)
  })

  it('renders reg.exe arguments as an argument array, not a shell line', () => {
    expect(regAddArgs({ key: 'HKCU\\X', value: null, data: 'URL:dsh-notify Protocol' })).toEqual([
      'add',
      'HKCU\\X',
      '/ve',
      '/t',
      'REG_SZ',
      '/d',
      'URL:dsh-notify Protocol',
      '/f',
    ])
    expect(regAddArgs({ key: 'HKCU\\X', value: 'DisplayName', data: 'DeepSeek Harness' })).toEqual([
      'add',
      'HKCU\\X',
      '/v',
      'DisplayName',
      '/t',
      'REG_SZ',
      '/d',
      'DeepSeek Harness',
      '/f',
    ])
    expect(regQueryArgs('HKCU\\X', null)).toEqual(['query', 'HKCU\\X', '/ve'])
    expect(regQueryArgs('HKCU\\X', 'DisplayName')).toEqual([
      'query',
      'HKCU\\X',
      '/v',
      'DisplayName',
    ])
  })

  it('reads the value column from a real reg.exe table, including an empty value', () => {
    const stdout = ['', AUMID_KEY, '    DisplayName    REG_SZ    DeepSeek Harness', '', ''].join(
      '\r\n',
    )
    expect(parseRegQueryValue(stdout, 'DisplayName')).toBe('DeepSeek Harness')
    const empty = `\r\n${SCHEME_KEY}\r\n    URL Protocol    REG_SZ    \r\n\r\n`
    expect(parseRegQueryValue(empty, 'URL Protocol')).toBe('')
  })

  it('reads the default value without depending on the localized label', () => {
    const english = `\r\n${SCHEME_KEY}\r\n    (Default)    REG_SZ    URL:dsh-notify Protocol\r\n\r\n`
    const localized = `\r\n${SCHEME_KEY}\r\n    (默认)    REG_SZ    URL:dsh-notify Protocol\r\n\r\n`
    expect(parseRegQueryValue(english, null)).toBe('URL:dsh-notify Protocol')
    expect(parseRegQueryValue(localized, null)).toBe('URL:dsh-notify Protocol')
  })
})

describe('win32 toast backend', () => {
  it('reports unsupported on a non-Windows platform without starting a process', async () => {
    const os = createFakeOs()
    const backend = createWin32ToastBackend({ platform: 'linux', processes: os.runner })
    await expect(backend.probe()).resolves.toBe(false)
    await expect(backend.show(item())).resolves.toEqual({
      ok: false,
      reason: 'unsupported-platform',
    })
    expect(os.requests).toHaveLength(0)
    await backend.dispose()
  })

  it('does not reserve a desktop protocol or write a port for probes and web toasts', async () => {
    const os = createFakeOs()
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    try {
      await expect(backend.probe()).resolves.toBe(true)
      const afterFirstProbe = os.requests.length
      expect(os.values.get(AUMID_KEY)?.get('DisplayName')).toBe('DeepSeek Harness')
      await expect(backend.probe()).resolves.toBe(true)
      expect(os.requests).toHaveLength(afterFirstProbe)
      await backend.show(item())
      expect(os.values.has(SCHEME_KEY)).toBe(false)
      expect(os.requests).toHaveLength(4)
    } finally {
      await backend.dispose()
    }
  })

  it('never overwrites another application display name', async () => {
    const os = createFakeOs()
    os.values.set(AUMID_KEY, new Map([['DisplayName', 'Other']]))
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.probe()).resolves.toBe(false)
    expect(os.values.get(AUMID_KEY)?.get('DisplayName')).toBe('Other')
    await backend.dispose()
  })

  it('refuses a stale owner marker when the command was replaced', async () => {
    const os = createFakeOs()
    os.values.set(SCHEME_KEY, new Map([['Owner', 'yunaxis:dsh-desktop-notify']]))
    os.values.set(COMMAND_KEY, new Map([['(Default)', 'foreign']]))
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.unregister?.()).resolves.toBe(false)
    expect(os.values.get(COMMAND_KEY)?.get('(Default)')).toBe('foreign')
    await backend.dispose()
  })

  it('shares concurrent probes but allows a new attempt after failure', async () => {
    const os = createFakeOs({ probe: FAILED })
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    try {
      const outcomes = await Promise.all(Array.from({ length: 12 }, () => backend.probe()))
      expect(outcomes).toEqual(Array(12).fill(false))
      expect(os.requests.filter((request) => request.args.includes('-Probe'))).toHaveLength(1)
      await expect(backend.probe()).resolves.toBe(false)
      expect(os.requests.filter((request) => request.args.includes('-Probe'))).toHaveLength(2)
    } finally {
      await backend.dispose()
    }
  })

  it('does not report a successful probe after disposal during the launch check', async () => {
    const os = createFakeOs()
    const launch = Promise.withResolvers<void>()
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: {
        async run(request, signal) {
          if (request.args[0] !== 'query' || request.args[1] !== 'HKCU\\Software\\Classes\\dsh') {
            return os.runner.run(request, signal)
          }
          launch.resolve()
          await once(signal, 'abort')
          return { kind: 'cancelled', code: null, stdout: '' }
        },
      },
    })
    const probe = backend.probe()
    await launch.promise
    await backend.dispose()
    await expect(probe).resolves.toBe(false)
  })

  it('runs the probe helper without sending toast XML', async () => {
    const os = createFakeOs()
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.probe()).resolves.toBe(true)
    const probe = toastRequests(os.requests)[0]
    expect(probe?.args).toContain('-Probe')
    expect(probe?.stdin).toBeUndefined()
    await backend.dispose()
  })

  it('refuses a notification with no text at all', async () => {
    const os = createFakeOs()
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.show(item({ title: '', body: '  ' }))).resolves.toEqual({
      ok: false,
      reason: 'text-empty',
    })
    expect(os.requests).toHaveLength(0)
    await backend.dispose()
  })

  it('keeps showing when the click registration fails and reports the click path', async () => {
    const os = createFakeOs({ failProtocolAdds: true })
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      portFile: 'unused',
      activationOrigin: () => 'http://127.0.0.1:3080',
    })
    await expect(backend.probe()).resolves.toBe(true)
    await expect(backend.show(item({ activationUrl: ACTION }))).resolves.toEqual({ ok: true })
    expect(backend.clickStatus?.()).toBe('failed')
    expect(toastRequests(os.requests).at(-1)?.stdin).not.toContain('<action')
    await backend.dispose()
  })

  it('reports an unavailable identity when the AUMID write cannot be verified', async () => {
    const os = createFakeOs({ failAdds: true })
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.probe()).resolves.toBe(false)
    expect(backend.unavailable?.()).toBe('registration-failed')
    await backend.dispose()
  })

  it('treats a disabled notification setting as unavailable', async () => {
    const os = createFakeOs({ toastSetting: 'DisabledForApplication' })
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.probe()).resolves.toBe(false)
    expect(backend.unavailable?.()).toBe('notifications-disabled')
    await expect(backend.show(item())).resolves.toEqual({ ok: false, reason: 'toast-exit' })
    await backend.dispose()
  })

  it('returns false instead of throwing when the process boundary rejects', async () => {
    const runner: Win32ProcessRunner = {
      async run() {
        throw new Error('process boundary failed')
      },
    }
    const backend = createWin32ToastBackend({ platform: 'win32', processes: runner })
    await expect(backend.probe()).resolves.toBe(false)
    await backend.dispose()
  })

  it('returns false instead of throwing when the toast probe exits non-zero', async () => {
    const os = createFakeOs({ probe: FAILED })
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.probe()).resolves.toBe(false)
    await backend.dispose()
  })

  it('shows escaped text through stdin and uses the fixed PowerShell argument shape', async () => {
    const os = createFakeOs()
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    const result = await backend.show(
      item({ title: 'a & b <c> "d" \'e\'', body: '<script>alert(1)</script>' }),
    )
    expect(result).toEqual({ ok: true })
    const show = toastRequests(os.requests)[0]
    expect(show).toBeDefined()
    const args = show?.args ?? []
    expect(args.slice(0, 7)).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
    ])
    expect(show?.stdin).toContain('a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;')
    expect(show?.stdin).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(show?.stdin).toContain(
      'launch="http://127.0.0.1:3080/dnotify/click?t=ddn1.payload.signature"',
    )
    expect(argumentAfter(show as ProcessRequest, '-Tag')).toBe('ddn:d_0123456789abcdef')
    await backend.dispose()
  })

  it('caps concurrent helpers and reports an overloaded show', async () => {
    const os = createFakeOs()
    let running = 0
    let peak = 0
    const gated: Win32ProcessRunner = {
      async run(request, signal) {
        if (
          request.args[0] === 'add' ||
          request.args[0] === 'query' ||
          request.args.includes('-Command')
        ) {
          return os.runner.run(request, signal)
        }
        running += 1
        peak = Math.max(peak, running)
        await new Promise((resolve) => {
          setTimeout(resolve, 5)
        })
        running -= 1
        return { kind: 'ok', code: 0, stdout: 'shown' }
      },
    }
    const backend = createWin32ToastBackend({ platform: 'win32', processes: gated })
    const results = await Promise.all(Array.from({ length: 12 }, () => backend.show(item())))
    expect(peak).toBeLessThanOrEqual(3)
    expect(results.filter((result) => result.ok)).toHaveLength(11)
    expect(
      results.filter((result) => !result.ok && result.reason === 'toast-overloaded'),
    ).toHaveLength(1)
    await backend.dispose()
  })

  it('coalesces a failed registration and retries it only after the cooldown', async () => {
    const os = createFakeOs({ failProtocolAdds: true })
    let clock = 0
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      now: () => clock,
      portFile: 'unused',
      activationOrigin: () => 'http://127.0.0.1:3080',
    })
    const show = () => backend.show(item({ activationUrl: ACTION }))
    const attempts = () => os.requests.filter((r) => r.stdin?.includes('"register"')).length
    await Promise.all([show(), show()])
    expect(backend.clickStatus?.()).toBe('failed')
    expect(attempts()).toBe(1)
    clock += 29_999
    await show()
    expect(attempts()).toBe(1)
    clock += 1
    await show()
    expect(attempts()).toBe(2)
    await backend.dispose()
  })

  it('does not overwrite a protocol key owned by another program', async () => {
    const os = createFakeOs()
    os.values.set(SCHEME_KEY, new Map([['Owner', 'another-app']]))
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      portFile: 'unused',
      activationOrigin: () => 'http://127.0.0.1:3080',
    })
    await expect(backend.probe()).resolves.toBe(true)
    await backend.show(item({ activationUrl: ACTION }))
    expect(backend.clickStatus?.()).toBe('failed')
    expect(os.values.get(SCHEME_KEY)?.get('Owner')).toBe('another-app')
    await backend.dispose()
  })

  it('unregisters only a protocol key it owns', async () => {
    const os = createFakeOs()
    os.values.set(SCHEME_KEY, new Map([['Owner', 'another-app']]))
    const foreign = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(foreign.unregister?.()).resolves.toBe(false)
    expect(os.values.has(SCHEME_KEY)).toBe(true)
    await foreign.dispose()

    const own = createFakeOs()
    const script = fileURLToPath(new URL('../../assets/notify-click.ps1', import.meta.url))
    for (const write of registryWrites(script) ?? []) {
      const key = own.values.get(write.key) ?? new Map<string, string>()
      key.set(write.value ?? '(Default)', write.data)
      own.values.set(write.key, key)
    }
    const backend = createWin32ToastBackend({ platform: 'win32', processes: own.runner })
    await expect(backend.unregister?.()).resolves.toBe(true)
    expect(own.values.has(SCHEME_KEY)).toBe(false)
    expect(own.values.has(AUMID_KEY)).toBe(true)
    await backend.dispose()
  })

  it('leaves the protocol key alone when ownership cannot be verified', async () => {
    const os = createFakeOs({ unverifiableOwner: true })
    os.values.set(SCHEME_KEY, new Map([['Owner', 'another-app']]))
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      portFile: 'unused',
      activationOrigin: () => 'http://127.0.0.1:3080',
    })
    await expect(backend.probe()).resolves.toBe(true)
    await backend.show(item({ activationUrl: ACTION }))
    expect(backend.clickStatus?.()).toBe('failed')
    expect(os.values.get(SCHEME_KEY)?.get('Owner')).toBe('another-app')
    await backend.dispose()
  })

  it('does not delete a key it cannot prove it owns', async () => {
    const os = createFakeOs({ unverifiableOwner: true })
    os.values.set(SCHEME_KEY, new Map([['Owner', 'yunaxis:dsh-desktop-notify']]))
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.unregister?.()).resolves.toBe(false)
    expect(os.values.has(SCHEME_KEY)).toBe(true)
    await backend.dispose()
  })

  it('stops an in-flight toast before clearing the history', async () => {
    const os = createFakeOs()
    const order: string[] = []
    let toastCalls = 0
    let secondStarted: () => void = () => undefined
    const started = new Promise<void>((resolve) => {
      secondStarted = resolve
    })
    const runner: Win32ProcessRunner = {
      run(request, signal) {
        if (
          request.args[0] === 'add' ||
          request.args[0] === 'query' ||
          request.args.includes('-Command')
        ) {
          return os.runner.run(request, signal)
        }
        if (request.args.includes('-Clear')) {
          order.push('clear')
          return Promise.resolve({ kind: 'ok', code: 0, stdout: 'cleared' })
        }
        toastCalls += 1
        if (toastCalls === 1) return Promise.resolve({ kind: 'ok', code: 0, stdout: 'shown' })
        order.push('second-start')
        secondStarted()
        return new Promise<ProcessOutcome>((resolve) => {
          const aborted = (): void => {
            order.push('second-aborted')
            resolve({ kind: 'cancelled', code: null, stdout: '' })
          }
          if (signal.aborted) aborted()
          else signal.addEventListener('abort', aborted, { once: true })
        })
      },
    }
    const backend = createWin32ToastBackend({ platform: 'win32', processes: runner })
    await expect(backend.show(item())).resolves.toEqual({ ok: true })
    const second = backend.show(item())
    await started
    await expect(backend.clearHistory?.()).resolves.toBe(true)
    await expect(second).resolves.toEqual({ ok: false, reason: 'toast-cancelled' })
    expect(order).toEqual(['second-start', 'second-aborted', 'clear'])
    await backend.dispose()
  })

  it('clears the toast history only after a toast of this process', async () => {
    // The no-toast case is checked on its own backend: clearing stops shows,
    // because the host only clears while it is shutting down.
    const empty = createFakeOs()
    const idle = createWin32ToastBackend({ platform: 'win32', processes: empty.runner })
    await expect(idle.clearHistory?.()).resolves.toBe(true)
    expect(toastRequests(empty.requests)).toHaveLength(0)
    await idle.dispose()

    const os = createFakeOs()
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.show(item())).resolves.toEqual({ ok: true })
    await expect(backend.clearHistory?.()).resolves.toBe(true)
    const clear = toastRequests(os.requests).find((request) => request.args.includes('-Clear'))
    expect(clear).toBeDefined()
    expect(clear?.args).toContain('-Aumid')
    expect(clear?.stdin).toBeUndefined()
    const path = clear && argumentAfter(clear, '-File')
    const script = await readFile(path ?? '', 'utf8')
    expect(script).not.toContain('History.Clear(')
    expect(script).toContain('History.RemoveGroup(')
    expect(script).toContain('$toast.Group')
    // The call is terminal: a late show is refused instead of landing after it.
    await expect(backend.show(item())).resolves.toMatchObject({ ok: false, reason: 'disposed' })
    await backend.dispose()
  })

  it('passes the same tag twice so the platform can replace one toast', async () => {
    const os = createFakeOs()
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.show(item())).resolves.toEqual({ ok: true })
    await expect(backend.show(item({ body: '第二条正文' }))).resolves.toEqual({ ok: true })
    const tags = toastRequests(os.requests).map((request) => argumentAfter(request, '-Tag'))
    expect(tags).toEqual(['ddn:d_0123456789abcdef', 'ddn:d_0123456789abcdef'])
    await backend.dispose()
  })

  it('refuses a control character before any process starts', async () => {
    const os = createFakeOs()
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.show(item({ title: 'bad\u0000title' }))).resolves.toEqual({
      ok: false,
      reason: 'text-invalid',
    })
    expect(os.requests).toHaveLength(0)
    await backend.dispose()
  })

  it('shows a clickless toast when the activation URL is not representable', async () => {
    const os = createFakeOs()
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(
      backend.show(item({ activationUrl: 'http://192.0.2.1:3080/dnotify/activate?t=x' })),
    ).resolves.toEqual({ ok: true })
    const show = toastRequests(os.requests).find((request) => request.stdin !== undefined)
    expect(show?.stdin).not.toContain('launch=')
    expect(backend.describe?.().lastError).toMatchObject({
      stage: 'activation',
      code: 'activation-url-invalid',
    })
    await backend.dispose()
  })

  it('shows a toast whose activation URL uses the host HTTPS origin', async () => {
    const os = createFakeOs()
    const origin = 'https://dsh.example.test:3080'
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      activationOrigin: () => origin,
    })
    await expect(
      backend.show(item({ activationUrl: `${origin}/dnotify/activate?t=ddn1.a.b` })),
    ).resolves.toEqual({ ok: true })
    const show = toastRequests(os.requests).find((request) => request.stdin !== undefined)
    expect(show?.stdin).toContain('launch="https://dsh.example.test:3080/dnotify/click?t=ddn1.a.b"')
    await backend.dispose()
  })

  it('keeps the desktop shell click when the origin lookup throws', async () => {
    const os = createFakeOs()
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      activationOrigin: () => {
        throw new Error('web app not ready')
      },
    })
    await expect(backend.show(item({ activationUrl: 'dsh://open' }))).resolves.toEqual({
      ok: true,
    })
    const show = toastRequests(os.requests).find((request) => request.stdin !== undefined)
    expect(show?.stdin).toContain('launch="dsh://open"')
    await backend.dispose()
  })

  it('maps a timed-out helper to a safe failure reason', async () => {
    const os = createFakeOs({ toast: { kind: 'timeout', code: null, stdout: '' } })
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.show(item())).resolves.toEqual({ ok: false, reason: 'toast-timeout' })
    await backend.dispose()
  })

  it('removes its helper script on dispose and refuses later shows', async () => {
    const os = createFakeOs()
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.show(item())).resolves.toEqual({ ok: true })
    const show = toastRequests(os.requests)[0]
    const scriptPath = show === undefined ? undefined : argumentAfter(show, '-File')
    expect(scriptPath).toBeDefined()
    expect(existsSync(scriptPath ?? '')).toBe(true)
    await backend.dispose()
    await backend.dispose()
    expect(existsSync(scriptPath ?? '')).toBe(false)
    await expect(backend.show(item())).resolves.toEqual({ ok: false, reason: 'disposed' })
  })

  it('does not update the forwarder port for a rejected activation origin', async () => {
    const os = createFakeOs()
    const directory = await mkdtemp(join(tmpdir(), 'ddn-port-'))
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      portFile: join(directory, 'activate-port'),
      activationOrigin: () => 'https://example.invalid',
    })
    vi.mocked(mkdir).mockClear()
    try {
      await expect(backend.show(item())).resolves.toEqual({ ok: true })
      expect(backend.describe?.().lastError?.code).toBe('activation-url-invalid')
      expect(mkdir).not.toHaveBeenCalledWith(directory, { recursive: true })
    } finally {
      await backend.dispose()
    }
  })

  it('emits a separate protocol action only after registration and pinning the host port', async () => {
    const os = createFakeOs()
    const directory = await mkdtemp(join(tmpdir(), 'ddn-port-'))
    const portFile = join(directory, 'activate-port')
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      portFile,
      activationOrigin: () => 'http://127.0.0.1:3080',
    })
    try {
      await expect(backend.show(item({ activationUrl: ACTION }))).resolves.toEqual({ ok: true })
      const xml = toastRequests(os.requests)[0]?.stdin
      expect(xml).toContain('launch="dsh://open"')
      expect(xml).toContain(`content="打开会话" arguments="${ACTION}"`)
      expect(xml).not.toContain('/dnotify/click')
      expect(backend.clickStatus?.()).toBe('ready')
      expect(os.values.get(COMMAND_KEY)?.get('(Default)')).toContain('notify-click.ps1')
      expect(await readFile(portFile, 'utf8')).toBe('3080\n')
      expect(os.requests.some((r) => r.args.join(' ').includes('ddnw1'))).toBe(false)
      await expect(backend.unregister?.()).resolves.toBe(true)
      const calls = os.requests.length
      await expect(backend.unregister?.()).resolves.toBe(false)
      expect(os.requests).toHaveLength(calls)
      expect(backend.clickStatus?.()).toBe('unsupported')
      await backend.show(item({ activationUrl: ACTION }))
      expect(os.values.has(SCHEME_KEY)).toBe(false)
      expect(toastRequests(os.requests)[1]?.stdin).not.toContain('<action')
    } finally {
      await backend.dispose()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
