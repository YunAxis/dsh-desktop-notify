// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type { NotificationItem } from '../../src/host/native/backend.ts'
import { windowsPowerShellPath } from '../../src/host/native/system-paths.ts'
import {
  activationPort,
  buildToastXml,
  clickPort,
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
  type Win32PortIo,
  type Win32ProcessRunner,
} from '../../src/host/native/win32-toast.ts'
import { POWERSHELL_FLAGS, REGISTRY_TIMEOUT_MS } from '../../src/host/native/win32-toast-config.ts'
import {
  OWNER_QUERY_SCRIPT,
  REMOVE_PROTOCOL_SCRIPT,
  VERIFY_PROTOCOL_SCRIPT,
} from '../../src/host/native/win32-toast-scripts.ts'

vi.mock('node:fs/promises', { spy: true })

const NOW = 1_767_225_600_000
const AUMID_KEY = 'HKCU\\Software\\Classes\\AppUserModelId\\DSH'
const SCHEME_KEY = 'HKCU\\Software\\Classes\\dsh-notify'
const COMMAND_KEY = `${SCHEME_KEY}\\shell\\open\\command`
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

function readRegAdd(args: readonly string[]): { key: string; name: string; data: string } | null {
  const key = args[1]
  if (key === undefined) return null
  let name = '(Default)'
  let data = ''
  for (let index = 2; index < args.length; index += 1) {
    const token = args[index]
    if (token === '/v') {
      name = args[index + 1] ?? ''
      index += 1
    } else if (token === '/d') {
      data = args[index + 1] ?? ''
      index += 1
    }
  }
  return { key, name, data }
}

function readRegQuery(args: readonly string[]): { key: string; name: string } | null {
  const key = args[1]
  if (key === undefined) return null
  const slashValue = args.indexOf('/v')
  const name = args.includes('/ve') ? '(Default)' : (args[slashValue + 1] ?? '(Default)')
  return { key, name }
}

// Plain strings model REG_SZ. A typed string with the same data is not equivalent.
type FakeRegistryValue = string | { readonly kind: 'REG_EXPAND_SZ'; readonly data: string }

interface FakeOs {
  readonly runner: Win32ProcessRunner
  readonly requests: ProcessRequest[]
  readonly values: Map<string, Map<string, FakeRegistryValue>>
}

interface FakeOsOptions {
  readonly toast?: ProcessOutcome
  readonly probe?: ProcessOutcome
  readonly toastSetting?: string
  readonly failAdds?: boolean
  readonly failProtocolAdds?: boolean
  readonly unverifiableOwner?: boolean
}

/** Map-backed registry, fixed script exit codes, and no real OS processes. */
function createFakeOs(options: FakeOsOptions = {}): FakeOs {
  const values = new Map<string, Map<string, FakeRegistryValue>>()
  const requests: ProcessRequest[] = []
  const runner: Win32ProcessRunner = {
    async run(request) {
      requests.push(request)
      if (request.args[0] === 'add') {
        if (options.failAdds === true) return FAILED
        const key = request.args[1] ?? ''
        if (options.failProtocolAdds === true && !key.includes('AppUserModelId')) return FAILED
        const write = readRegAdd(request.args)
        if (write === null) return FAILED
        const bucket = values.get(write.key) ?? new Map<string, FakeRegistryValue>()
        bucket.set(write.name, write.data)
        values.set(write.key, bucket)
        return { kind: 'ok', code: 0, stdout: '' }
      }
      if (request.args[0] === 'query') {
        const query = readRegQuery(request.args)
        if (query === null || query.key === SCHEME_KEY || query.key === COMMAND_KEY) return FAILED
        const data = values.get(query.key)?.get(query.name)
        if (typeof data !== 'string') return FAILED
        return {
          kind: 'ok',
          code: 0,
          stdout: `\r\n${query.key}\r\n    ${query.name}    REG_SZ    ${data}\r\n\r\n`,
        }
      }
      if (request.args.includes('-Command')) {
        const scheme = values.get(SCHEME_KEY)
        const ownsKey = scheme?.get('Owner') === 'yunaxis:dsh-desktop-notify'
        const matchesCommand =
          typeof request.stdin === 'string' &&
          request.stdin !== '' &&
          values.get(COMMAND_KEY)?.get('(Default)') === request.stdin
        switch (argumentAfter(request, '-Command')) {
          case OWNER_QUERY_SCRIPT:
            if (options.unverifiableOwner === true) return { kind: 'exit', code: 14, stdout: '' }
            if (scheme === undefined) return { kind: 'exit', code: 10, stdout: '' }
            return { kind: 'exit', code: ownsKey ? 12 : 13, stdout: '' }
          case VERIFY_PROTOCOL_SCRIPT:
            if (
              scheme === undefined ||
              !ownsKey ||
              scheme.get('(Default)') !== 'URL:dsh-notify Protocol' ||
              scheme.get('URL Protocol') !== '' ||
              !matchesCommand
            ) {
              return { kind: 'exit', code: 13, stdout: '' }
            }
            return { kind: 'ok', code: 0, stdout: '' }
          case REMOVE_PROTOCOL_SCRIPT:
            if (scheme === undefined) return { kind: 'exit', code: 10, stdout: '' }
            if (!ownsKey || !matchesCommand) return { kind: 'exit', code: 13, stdout: '' }
            values.delete(COMMAND_KEY)
            values.delete(SCHEME_KEY)
            return { kind: 'exit', code: 12, stdout: '' }
          default:
            return FAILED
        }
      }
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
  return requests.filter((request) => request.args.includes('-File'))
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

  it('reads the port only from a loopback click launch', () => {
    expect(clickPort('http://127.0.0.1:3080/dnotify/click?t=ddn1.a.b')).toBe(3080)
    expect(clickPort('http://127.0.0.1/dnotify/click?t=ddn1.a.b')).toBe(80)
    expect(clickPort(null)).toBeNull()
    expect(clickPort('dsh://open')).toBeNull()
    expect(clickPort('https://127.0.0.1:3080/dnotify/click?t=x')).toBeNull()
    expect(clickPort('http://127.0.0.1:3080/dnotify/activate?t=x')).toBeNull()
    expect(clickPort('http://192.0.2.1:3080/dnotify/click?t=x')).toBeNull()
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

  it('registers AUMID and protocol once and answers a repeat probe without a process', async () => {
    const os = createFakeOs()
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.probe()).resolves.toBe(true)
    await vi.waitFor(() => expect(backend.clickStatus?.()).toBe('ready'))
    const afterFirstProbe = os.requests.length
    expect(os.values.get(AUMID_KEY)?.get('DisplayName')).toBe('DeepSeek Harness')
    expect(os.values.get(SCHEME_KEY)?.get('(Default)')).toBe('URL:dsh-notify Protocol')
    expect(os.values.get(SCHEME_KEY)?.get('URL Protocol')).toBe('')
    expect(os.values.get(COMMAND_KEY)?.get('(Default)')).toContain('notify-click.ps1')
    expect(os.values.get(COMMAND_KEY)?.get('(Default)')).toContain('-ExecutionPolicy Bypass')
    await expect(backend.probe()).resolves.toBe(true)
    expect(os.requests).toHaveLength(afterFirstProbe)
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
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.probe()).resolves.toBe(true)
    expect(backend.clickStatus?.()).toBe('failed')
    await expect(backend.show(item())).resolves.toEqual({ ok: true })
    await backend.dispose()
  })

  it.each([
    {
      field: 'protocol description',
      key: SCHEME_KEY,
      name: '(Default)',
      data: 'URL:Dsh-notify Protocol',
    },
    { field: 'protocol marker', key: SCHEME_KEY, name: 'URL Protocol', data: ' ' },
    { field: 'owner', key: SCHEME_KEY, name: 'Owner', data: 'Yunaxis:dsh-desktop-notify' },
    { field: 'command', key: COMMAND_KEY, name: '(Default)', data: 'other.exe' },
  ])('keeps showing when protocol verification rejects the $field', async ({ key, name, data }) => {
    const os = createFakeOs()
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: {
        async run(request, signal) {
          if (argumentAfter(request, '-Command') === VERIFY_PROTOCOL_SCRIPT) {
            os.values.get(key)?.set(name, data)
          }
          return os.runner.run(request, signal)
        },
      },
    })
    try {
      await expect(backend.probe()).resolves.toBe(true)
      await vi.waitFor(() => expect(backend.clickStatus?.()).toBe('failed'))
      await expect(backend.show(item())).resolves.toEqual({ ok: true })
    } finally {
      await backend.dispose()
    }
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

  it('does not retry a failed click registration on every show', async () => {
    const os = createFakeOs({ failProtocolAdds: true })
    let clock = NOW
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      now: () => clock,
    })
    await expect(backend.probe()).resolves.toBe(true)
    expect(backend.clickStatus?.()).toBe('failed')
    const adds = (): number => os.requests.filter((request) => request.args[0] === 'add').length
    expect(adds()).toBe(2)
    await expect(backend.show(item())).resolves.toEqual({ ok: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(adds()).toBe(2)
    // After the window, one show may try again (and fail again), in the
    // background, while the toast is still shown.
    clock += 31_000
    await expect(backend.show(item())).resolves.toEqual({ ok: true })
    const deadline = Date.now() + 1_000
    while (adds() === 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(adds()).toBe(3)
    await backend.dispose()
  })

  it.each([
    { name: 'another owner', owner: 'another-app' },
    { name: 'different casing', owner: 'Yunaxis:dsh-desktop-notify' },
    {
      name: 'different registry type',
      owner: { kind: 'REG_EXPAND_SZ', data: 'yunaxis:dsh-desktop-notify' },
    },
  ] as const)('does not overwrite a protocol key with $name', async ({ owner }) => {
    const os = createFakeOs()
    os.values.set(SCHEME_KEY, new Map([['Owner', owner]]))
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    try {
      await expect(backend.probe()).resolves.toBe(true)
      await vi.waitFor(() => expect(backend.clickStatus?.()).toBe('failed'))
      expect(os.values.get(SCHEME_KEY)?.get('Owner')).toBe(owner)
      expect(
        os.requests.filter((request) => request.args[0] === 'add').map((r) => r.args[1]),
      ).toEqual([AUMID_KEY])
      await expect(backend.unregister?.()).resolves.toBe(false)
      expect(os.requests.some((request) => request.args.includes(REMOVE_PROTOCOL_SCRIPT))).toBe(
        false,
      )
    } finally {
      await backend.dispose()
    }
  })

  it('unregisters only a protocol key it owns', async () => {
    const os = createFakeOs()
    os.values.set(SCHEME_KEY, new Map([['Owner', 'another-app']]))
    const foreign = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(foreign.unregister?.()).resolves.toBe(false)
    expect(os.values.has(SCHEME_KEY)).toBe(true)
    await foreign.dispose()

    const own = createFakeOs()
    const backend = createWin32ToastBackend({ platform: 'win32', processes: own.runner })
    await expect(backend.probe()).resolves.toBe(true)
    await vi.waitFor(() => expect(backend.clickStatus?.()).toBe('ready'))
    await expect(backend.unregister?.()).resolves.toBe(true)
    expect(own.values.has(SCHEME_KEY)).toBe(false)
    await backend.dispose()
  })

  it('leaves the protocol key alone when ownership cannot be verified', async () => {
    const os = createFakeOs({ unverifiableOwner: true })
    os.values.set(SCHEME_KEY, new Map([['Owner', 'another-app']]))
    const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
    await expect(backend.probe()).resolves.toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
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

  it('records the loopback port for the protocol forwarder', async () => {
    const os = createFakeOs()
    const directory = await mkdtemp(join(tmpdir(), 'ddn-port-'))
    const portFile = join(directory, 'activate-port')
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      portFile,
    })
    try {
      await expect(backend.show(item())).resolves.toEqual({ ok: true })
      await vi.waitFor(async () => {
        expect(await readFile(portFile, 'utf8')).toBe('3080\n')
      })
    } finally {
      await backend.dispose()
    }
  })

  it('keeps the previous loopback port when a later launch has no clickable target', async () => {
    const os = createFakeOs()
    const directory = await mkdtemp(join(tmpdir(), 'ddn-port-'))
    const portFile = join(directory, 'activate-port')
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      portFile,
    })
    try {
      await expect(backend.show(item())).resolves.toEqual({ ok: true })
      await vi.waitFor(async () => {
        expect(await readFile(portFile, 'utf8')).toBe('3080\n')
      })
      await expect(backend.show(item({ activationUrl: 'dsh://open' }))).resolves.toEqual({
        ok: true,
      })
      await new Promise((resolve) => setTimeout(resolve, 50))
      await expect(readFile(portFile, 'utf8')).resolves.toBe('3080\n')
    } finally {
      await backend.dispose()
    }
  })

  it('does not record a port for an HTTPS origin or a rejected activation URL', async () => {
    const os = createFakeOs()
    const directory = await mkdtemp(join(tmpdir(), 'ddn-port-'))
    const portFile = join(directory, 'activate-port')
    const https = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      portFile,
      activationOrigin: () => 'https://dsh.example.com',
    })
    const rejected = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      portFile,
      activationOrigin: () => 'https://dsh.example.com',
    })
    try {
      await expect(
        https.show(
          item({
            activationUrl: 'https://dsh.example.com/dnotify/activate?t=ddn1.payload.signature',
          }),
        ),
      ).resolves.toEqual({ ok: true })
      await new Promise((resolve) => setTimeout(resolve, 50))
      await expect(readFile(portFile, 'utf8')).rejects.toThrow()

      // The URL belongs to a different origin than the one the host serves.
      await expect(rejected.show(item())).resolves.toEqual({ ok: true })
      await new Promise((resolve) => setTimeout(resolve, 50))
      await expect(readFile(portFile, 'utf8')).rejects.toThrow()
    } finally {
      await https.dispose()
      await rejected.dispose()
    }
  })

  it('serializes an in-flight click registration before unregister removes the key', async () => {
    const os = createFakeOs()
    let release: () => void = () => undefined
    let reached: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const hit = new Promise<void>((resolve) => {
      reached = resolve
    })
    let held = false
    const runner: Win32ProcessRunner = {
      async run(request, signal) {
        if (!held && request.args[0] === 'add' && request.args[1] === COMMAND_KEY) {
          held = true
          reached()
          await gate
        }
        return os.runner.run(request, signal)
      },
    }
    const backend = createWin32ToastBackend({ platform: 'win32', processes: runner })
    try {
      const probe = backend.probe()
      await hit
      const removed = backend.unregister?.()
      release()
      await expect(probe).resolves.toBe(true)
      await expect(removed).resolves.toBe(true)
      expect(os.values.has(SCHEME_KEY)).toBe(false)
    } finally {
      await backend.dispose()
    }
  })

  it.each(['data', 'casing', 'registry type'] as const)(
    'does not remove a key whose command differs by %s',
    async (difference) => {
      const os = createFakeOs()
      const backend = createWin32ToastBackend({ platform: 'win32', processes: os.runner })
      try {
        await expect(backend.probe()).resolves.toBe(true)
        await vi.waitFor(() => expect(backend.clickStatus?.()).toBe('ready'))
        const command = os.values.get(COMMAND_KEY)
        const expected = command?.get('(Default)')
        if (command === undefined || typeof expected !== 'string')
          throw new Error('missing fixture')
        const actual = {
          data: 'other.exe',
          casing: expected.replace('notify-click.ps1', 'Notify-click.ps1'),
          'registry type': { kind: 'REG_EXPAND_SZ', data: expected },
        } as const
        command.set('(Default)', actual[difference])
        await expect(backend.unregister?.()).resolves.toBe(false)
        expect(os.requests.some((request) => request.args.includes(REMOVE_PROTOCOL_SCRIPT))).toBe(
          true,
        )
        expect(os.values.has(SCHEME_KEY)).toBe(true)
        expect(command.get('(Default)')).toBe(actual[difference])
      } finally {
        await backend.dispose()
      }
    },
  )

  it('requires the explicit removed exit code instead of generic PowerShell success', async () => {
    const os = createFakeOs()
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: {
        async run(request, signal) {
          if (argumentAfter(request, '-Command') === REMOVE_PROTOCOL_SCRIPT) {
            return { kind: 'ok', code: 0, stdout: 'removed' }
          }
          return os.runner.run(request, signal)
        },
      },
    })
    try {
      await expect(backend.probe()).resolves.toBe(true)
      await vi.waitFor(() => expect(backend.clickStatus?.()).toBe('ready'))
      await expect(backend.unregister?.()).resolves.toBe(false)
      expect(os.values.has(SCHEME_KEY)).toBe(true)
    } finally {
      await backend.dispose()
    }
  })

  it('accepts apostrophes but not double quotes or percent signs in the script path', () => {
    const unicode = protocolCommand('C:\\通知\\O\u0027Brien\\notify-click.ps1')
    expect(unicode).not.toBeNull()
    expect(unicode).toContain('O\u0027Brien')
    expect(protocolCommand('C:\\通知\\"quoted"\\notify-click.ps1')).toBeNull()
    expect(protocolCommand('C:\\通知\\100%\\notify-click.ps1')).toBeNull()
    expect(REMOVE_PROTOCOL_SCRIPT).not.toContain('O\u0027Brien')
  })

  it('round-trips one Unicode path containing an apostrophe through registration, read-back and removal', async () => {
    const os = createFakeOs()
    const directory = await mkdtemp(join(tmpdir(), "ddn-通知-O'Brien-"))
    const scriptPath = join(directory, 'notify-click.ps1')
    await writeFile(scriptPath, '# fixture\n')
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      clickScriptPath: scriptPath,
    })
    try {
      await expect(backend.probe()).resolves.toBe(true)
      await vi.waitFor(() => expect(backend.clickStatus?.()).toBe('ready'))
      const expected = protocolCommand(scriptPath)
      expect(expected).not.toBeNull()
      expect(expected).toContain(`-File "${scriptPath}" "%1"`)
      expect(os.values.get(COMMAND_KEY)?.get('(Default)')).toBe(expected)

      await expect(backend.unregister?.()).resolves.toBe(true)
      expect(os.values.has(SCHEME_KEY)).toBe(false)
      expect(os.values.has(COMMAND_KEY)).toBe(false)
      expect(os.values.get(AUMID_KEY)?.get('DisplayName')).toBe('DeepSeek Harness')
      expect(
        os.requests.filter((request) => request.args[0] === 'query').map((r) => r.args[1]),
      ).toEqual([AUMID_KEY, 'HKCU\\Software\\Classes\\dsh'])
      for (const script of [VERIFY_PROTOCOL_SCRIPT, REMOVE_PROTOCOL_SCRIPT]) {
        const checks = os.requests.filter((request) => request.args.includes(script))
        expect(checks).toEqual([
          {
            file: windowsPowerShellPath(),
            args: [...POWERSHELL_FLAGS, '-Command', script],
            stdin: expected,
            timeoutMs: REGISTRY_TIMEOUT_MS,
          },
        ])
        expect(script).not.toContain('notify-click.ps1')
        expect(script).toContain('OpenStandardInput')
      }
    } finally {
      await backend.dispose()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('recovers a same-value port write after a failure', async () => {
    const os = createFakeOs()
    const writes: string[] = []
    let failNext = true
    const portIo: Win32PortIo = {
      mkdir: async () => undefined,
      writeFile: async (_path, text) => {
        if (failNext) {
          failNext = false
          throw new Error('disk full')
        }
        writes.push(text)
      },
      unlink: async () => undefined,
    }
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      portFile: 'C:\\temp\\activate-port',
      portIo,
    })
    try {
      await expect(backend.show(item())).resolves.toEqual({ ok: true })
      await vi.waitFor(() => expect(failNext).toBe(false))
      await new Promise((resolve) => setTimeout(resolve, 10))
      await expect(backend.show(item())).resolves.toEqual({ ok: true })
      await vi.waitFor(() => expect(writes).toEqual(['3080\n']))
    } finally {
      await backend.dispose()
    }
  })

  it('does not let an older failed write cancel a newer port choice', async () => {
    const os = createFakeOs()
    const writes: string[] = []
    let rejectFirst: (error: Error) => void = () => undefined
    let writeCalls = 0
    const portIo: Win32PortIo = {
      mkdir: async () => undefined,
      writeFile: async (_path, text) => {
        writeCalls += 1
        if (writeCalls === 1) {
          await new Promise<void>((_resolve, reject) => {
            rejectFirst = reject
          })
          throw new Error('stale I/O failure')
        }
        writes.push(text)
      },
      unlink: async () => undefined,
    }
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      portFile: 'C:\\temp\\activate-port',
      portIo,
    })
    try {
      await expect(backend.show(item())).resolves.toEqual({ ok: true })
      await vi.waitFor(() => expect(writeCalls).toBe(1))
      await expect(
        backend.show(
          item({
            activationUrl: 'http://127.0.0.1:4080/dnotify/activate?t=ddn1.payload.signature',
          }),
        ),
      ).resolves.toEqual({ ok: true })
      rejectFirst(new Error('stale I/O failure'))
      await vi.waitFor(() => expect(writes).toEqual(['4080\n']))
    } finally {
      await backend.dispose()
    }
  })

  it('keeps a newer same-value port write when the older A write fails after A to B to A', async () => {
    const os = createFakeOs()
    const writes: string[] = []
    let rejectFirst: (error: Error) => void = () => undefined
    let writeCalls = 0
    const portIo: Win32PortIo = {
      mkdir: async () => undefined,
      writeFile: async (_path, text) => {
        writeCalls += 1
        if (writeCalls === 1) {
          await new Promise<void>((_resolve, reject) => {
            rejectFirst = reject
          })
          throw new Error('stale A write failure')
        }
        writes.push(text)
      },
      unlink: async () => undefined,
    }
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      portFile: 'C:\\temp\\activate-port',
      portIo,
    })
    try {
      await expect(backend.show(item())).resolves.toEqual({ ok: true })
      await vi.waitFor(() => expect(writeCalls).toBe(1))
      await expect(
        backend.show(
          item({
            activationUrl: 'http://127.0.0.1:4080/dnotify/activate?t=ddn1.payload.signature',
          }),
        ),
      ).resolves.toEqual({ ok: true })
      await expect(backend.show(item())).resolves.toEqual({ ok: true })
      rejectFirst(new Error('stale A write failure'))
      await vi.waitFor(() => expect(writes).toEqual(['3080\n']))
      expect(writeCalls).toBe(2)
      // The stale failure must not invalidate the newer A in the in-memory memo.
      await expect(backend.show(item())).resolves.toEqual({ ok: true })
      expect(writeCalls).toBe(2)
      expect(writes).toEqual(['3080\n'])
    } finally {
      rejectFirst(new Error('test cleanup'))
      await backend.dispose()
    }
  })

  it('cancels queued port writes on close and waits for an in-flight write', async () => {
    const os = createFakeOs()
    const writes: string[] = []
    let release: () => void = () => undefined
    let writeCalls = 0
    const portIo: Win32PortIo = {
      mkdir: async () => undefined,
      writeFile: async (_path, text) => {
        writeCalls += 1
        await new Promise<void>((resolve) => {
          release = resolve
        })
        writes.push(text)
      },
      unlink: async () => undefined,
    }
    const backend = createWin32ToastBackend({
      platform: 'win32',
      processes: os.runner,
      portFile: 'C:\\temp\\activate-port',
      portIo,
    })
    await expect(backend.show(item())).resolves.toEqual({ ok: true })
    await vi.waitFor(() => expect(writeCalls).toBe(1))
    await expect(
      backend.show(
        item({ activationUrl: 'http://127.0.0.1:4080/dnotify/activate?t=ddn1.payload.signature' }),
      ),
    ).resolves.toEqual({ ok: true })
    let closed = false
    const closing = backend.dispose().then(() => {
      closed = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(closed).toBe(false)
    release()
    await closing
    expect(writes).toEqual(['3080\n'])
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(writes).toEqual(['3080\n'])
  })
})

const POWERSHELL =
  process.env.SystemRoot === undefined
    ? 'powershell.exe'
    : join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

const FORWARDER_SCRIPT = fileURLToPath(new URL('../../assets/notify-click.ps1', import.meta.url))

it('configures the compatibility forwarder for one HTTP hop and a 2xx response', async () => {
  const script = await readFile(FORWARDER_SCRIPT, 'utf8')
  expect(script).toMatch(/\$request\.AllowAutoRedirect = \$false[\s\S]*\$request\.GetResponse\(\)/)
  expect(script).toContain("if ($status -lt 200 -or $status -ge 300) { Fail 'request-failed' }")
})

/** Isolate the forwarder from a usable profile in the test environment. */
const FORWARDER_PROFILE = mkdtempSync(join(tmpdir(), 'ddn-forwarder-'))

interface StubRequest {
  readonly method: string
  readonly url: string
  readonly body: string
}

interface StubServer {
  readonly server: Server
  readonly port: number
  readonly requests: StubRequest[]
}

async function startStub(status = 200): Promise<StubServer> {
  const requests: StubRequest[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    request.on('end', () => {
      requests.push({ method: request.method ?? '', url: request.url ?? '', body })
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(status === 200 ? '{"plan":"delivered"}' : '{"type":"internal"}')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no stub port')
  return { server, port: (address as AddressInfo).port, requests }
}

async function closeStub(stub: StubServer): Promise<void> {
  await new Promise<void>((resolveClose) => {
    stub.server.close(() => resolveClose())
    stub.server.closeAllConnections()
  })
}

interface ForwarderResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

function profileWithPort(port: number): string {
  const profile = mkdtempSync(join(tmpdir(), 'ddn-forwarder-'))
  mkdirSync(join(profile, 'dsh-desktop-notify'))
  writeFileSync(join(profile, 'dsh-desktop-notify', 'activate-port'), `${port}\n`)
  return profile
}

function runForwarder(
  args: readonly string[],
  env: NodeJS.ProcessEnv = {},
): Promise<ForwarderResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(
      POWERSHELL,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        FORWARDER_SCRIPT,
        ...args,
      ],
      {
        windowsHide: true,
        env: {
          ...process.env,
          DSH_DDN_ACTIVATE_BASE: '',
          LOCALAPPDATA: FORWARDER_PROFILE,
          ...env,
        },
      },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', rejectRun)
    child.on('close', (code) => resolveRun({ code, stdout, stderr }))
  })
}

describe.skipIf(process.platform !== 'win32')('notify-click.ps1', () => {
  it('forwards a dsh-notify URI as one loopback POST without printing the token', async () => {
    const stub = await startStub()
    try {
      const token = 'ddn1.payload.signature'
      const uri = `dsh-notify:http://127.0.0.1:${stub.port}/dnotify/activate?t=${token}`
      const result = await runForwarder([uri], { LOCALAPPDATA: profileWithPort(stub.port) })
      expect(result.code).toBe(0)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe('')
      expect(stub.requests).toHaveLength(1)
      expect(stub.requests[0]).toMatchObject({
        method: 'POST',
        url: `/dnotify/activate?t=${token}`,
      })
      expect(result.stderr).not.toContain(token)
    } finally {
      await closeStub(stub)
    }
  }, 15_000)

  it('accepts a token and URI above the old forwarder limits', async () => {
    const stub = await startStub()
    try {
      const token = 'a'.repeat(5000)
      const uri = `dsh-notify:http://127.0.0.1:${stub.port}/dnotify/activate?t=${token}`
      const result = await runForwarder([uri], { LOCALAPPDATA: profileWithPort(stub.port) })
      expect(result.code).toBe(0)
      expect(stub.requests[0]?.url).toBe(`/dnotify/activate?t=${token}`)
      expect(result.stderr).not.toContain(token)
    } finally {
      await closeStub(stub)
    }
  }, 15_000)

  it('reports a failed POST without printing the token', async () => {
    const stub = await startStub(500)
    try {
      const token = 'ddn1.payload.signature'
      const uri = `dsh-notify:http://127.0.0.1:${stub.port}/dnotify/activate?t=${token}`
      const result = await runForwarder([uri], { LOCALAPPDATA: profileWithPort(stub.port) })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('request-failed')
      expect(result.stderr).not.toContain(token)
      expect(stub.requests).toHaveLength(1)
    } finally {
      await closeStub(stub)
    }
  }, 15_000)

  it('rejects a non-dsh-notify scheme and a non-loopback host', async () => {
    const schemeResult = await runForwarder(['http://127.0.0.1:3999/dnotify/activate?t=x'])
    expect(schemeResult.code).toBe(1)
    expect(schemeResult.stderr).toContain('scheme')
    expect(schemeResult.stderr).not.toContain('t=x')
    const hostResult = await runForwarder(['dsh-notify:http://192.0.2.1:3999/dnotify/activate?t=x'])
    expect(hostResult.code).toBe(1)
    expect(hostResult.stderr).toContain('target-host')
  }, 15_000)

  it('rejects a token outside the allowed charset without making a request', async () => {
    const result = await runForwarder([
      'dsh-notify:http://127.0.0.1:3999/dnotify/activate?t=ddn1!.signature',
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('target-token')
    expect(result.stderr).not.toContain('ddn1!')
  }, 15_000)

  it('posts to the environment-provided loopback origin when set', async () => {
    const origin = await startStub()
    const override = await startStub()
    try {
      const uri = `dsh-notify:http://127.0.0.1:${origin.port}/dnotify/activate?t=ddn1.a.b`
      const result = await runForwarder([uri], {
        DSH_DDN_ACTIVATE_BASE: `http://127.0.0.1:${override.port}`,
      })
      expect(result.code).toBe(0)
      expect(origin.requests).toHaveLength(0)
      expect(override.requests).toHaveLength(1)
      expect(override.requests[0]?.url).toBe('/dnotify/activate?t=ddn1.a.b')
    } finally {
      await closeStub(origin)
      await closeStub(override)
    }
  }, 15_000)

  it('fails closed when the host has not recorded a receiving port', async () => {
    const stub = await startStub()
    const profile = mkdtempSync(join(tmpdir(), 'ddn-forwarder-'))
    try {
      const uri = `dsh-notify:http://127.0.0.1:${stub.port}/dnotify/activate?t=ddn1.a.b`
      const result = await runForwarder([uri], { LOCALAPPDATA: profile })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('target-port-unavailable')
      expect(stub.requests).toHaveLength(0)
    } finally {
      await closeStub(stub)
    }
  }, 15_000)

  it('refuses a URI port that disagrees with the recorded one', async () => {
    const stub = await startStub()
    const profile = mkdtempSync(join(tmpdir(), 'ddn-forwarder-'))
    mkdirSync(join(profile, 'dsh-desktop-notify'))
    writeFileSync(join(profile, 'dsh-desktop-notify', 'activate-port'), '1\n')
    try {
      const uri = `dsh-notify:http://127.0.0.1:${stub.port}/dnotify/activate?t=ddn1.a.b`
      const result = await runForwarder([uri], { LOCALAPPDATA: profile })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('target-port-mismatch')
      expect(stub.requests).toHaveLength(0)
    } finally {
      await closeStub(stub)
    }
  }, 15_000)

  it('accepts a URI port that matches the recorded one', async () => {
    const stub = await startStub()
    const profile = mkdtempSync(join(tmpdir(), 'ddn-forwarder-'))
    mkdirSync(join(profile, 'dsh-desktop-notify'))
    writeFileSync(join(profile, 'dsh-desktop-notify', 'activate-port'), `${stub.port}\n`)
    try {
      const uri = `dsh-notify:http://127.0.0.1:${stub.port}/dnotify/activate?t=ddn1.a.b`
      const result = await runForwarder([uri], { LOCALAPPDATA: profile })
      expect(result.code).toBe(0)
      expect(stub.requests).toHaveLength(1)
    } finally {
      await closeStub(stub)
    }
  }, 15_000)
})
