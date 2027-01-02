// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import type { NotificationItem } from '../../src/host/native/backend.ts'
import { windowsPowerShellPath } from '../../src/host/native/system-paths.ts'
import {
  createWin32ToastBackend,
  type ProcessRequest,
  parseRegQueryValue,
  protocolCommand,
  regAddArgs,
  registryWrites,
  regQueryArgs,
  type Win32PortIo,
} from '../../src/host/native/win32-toast.ts'

const AUMID_KEY = 'HKCU\\Software\\Classes\\AppUserModelId\\DSH'
const SCHEME_KEY = 'HKCU\\Software\\Classes\\dsh-notify'
const COMMAND_KEY = `${SCHEME_KEY}\\shell\\open\\command`
const ACTION = `dsh-notify:http://127.0.0.1:3080/dnotify/activate?t=ddnw1.${'a'.repeat(32)}`

describe('registry plan', () => {
  const scriptPath = 'C:\\Program Files\\dsh\\assets\\notify-click.ps1'

  it('accepts apostrophes but not double quotes or percent signs in the script path', () => {
    const unicode = protocolCommand('C:\\通知\\O\u0027Brien\\notify-click.ps1')
    expect(unicode).not.toBeNull()
    expect(unicode).toContain('O\u0027Brien')
    expect(protocolCommand('C:\\通知\\"quoted"\\notify-click.ps1')).toBeNull()
    expect(protocolCommand('C:\\通知\\100%\\notify-click.ps1')).toBeNull()
  })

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

function fixture(write: Win32PortIo['writeFile'] = async () => undefined) {
  const requests: ProcessRequest[] = []
  const portIo = {
    mkdir: vi.fn(async () => undefined),
    writeFile: vi.fn(write),
    unlink: vi.fn(async () => undefined),
  }
  let origin = 'http://127.0.0.1:3080'
  const backend = createWin32ToastBackend({
    platform: 'win32',
    portFile: 'activate-port',
    portIo,
    activationOrigin: () => origin,
    processes: {
      async run(request) {
        requests.push(request)
        return {
          kind: 'ok',
          code: 0,
          stdout: request.args.includes('-Command') ? 'verified' : 'Enabled',
        }
      },
    },
  })
  const xml = () => requests.filter((r) => r.args.includes('-File') && r.stdin).map((r) => r.stdin)
  const registrations = () => requests.filter((r) => r.stdin?.includes('"register"'))
  function show(
    activationUrl: string | null = ACTION,
    targetKind: NotificationItem['targetKind'] = 'session',
  ) {
    return backend.show({
      deliveryId: 'd_0123456789abcdef',
      title: '回复已完成',
      body: '会话 A 的本轮回复已完成。',
      tag: 'ddn:d_0123456789abcdef',
      activationUrl,
      targetKind,
      iconPath: null,
      createdAtMs: 0,
    })
  }
  function setOrigin(value: string) {
    origin = value
  }
  return { backend, xml, registrations, show, setOrigin, portIo }
}

const OTHER = ACTION.replace(':3080/', ':4080/')

describe('Desktop action port', () => {
  it('ignores probes, Web clicks, shell focus, mismatched origins and unusable actions', async () => {
    const { backend, show, portIo, registrations, xml, setOrigin } = fixture()
    try {
      await expect(backend.probe()).resolves.toBe(true)
      await show('http://127.0.0.1:3080/dnotify/activate?t=ddn1.a.b')
      expect(xml().at(-1)).toContain('/dnotify/click')
      await show('dsh://open')
      await show(null)
      await show(ACTION, 'none')
      await show(ACTION, 'url')
      await show(OTHER)
      await show(ACTION.replace('/activate', '/click'))
      await show(ACTION.replace('127.0.0.1', '192.0.2.1'))
      await show(ACTION.replace('http:', 'https:'))
      await show(ACTION.replace(':3080/', '/'))
      await show(`${ACTION}&extra=1`)
      setOrigin('https://dsh.example.com')
      await show('https://dsh.example.com/dnotify/activate?t=ddn1.a.b')
      expect(xml().at(-1)).toContain('https://dsh.example.com/dnotify/click')
      await show('http://127.0.0.1:3080/dnotify/activate?t=ddn1.a.b')
      expect(backend.describe?.().lastError?.code).toBe('activation-url-invalid')
      expect(xml().join('')).not.toContain('<action')
      expect(registrations()).toHaveLength(0)
      expect(portIo.mkdir).not.toHaveBeenCalled()
      expect(portIo.writeFile).not.toHaveBeenCalled()
    } finally {
      await backend.dispose()
    }
  })

  it('pins a page action once and keeps the port for earlier toasts on non-action launches', async () => {
    const { backend, show, portIo, registrations, xml } = fixture()
    try {
      await show(ACTION, 'page')
      expect(xml()[0]).toContain(`content="打开页面" arguments="${ACTION}"`)
      await show()
      await show('dsh://open')
      await show(null)
      await show(OTHER)
      expect(registrations()).toHaveLength(1)
      expect(portIo.writeFile.mock.calls).toEqual([['activate-port', '3080\n']])
      expect(portIo.unlink).not.toHaveBeenCalled()
    } finally {
      await backend.dispose()
    }
  })

  it('omits an action on a failed write and retries the same port without registering again', async () => {
    const { backend, show, portIo, registrations, xml } = fixture()
    portIo.writeFile.mockRejectedValueOnce(new Error('disk full'))
    try {
      await expect(show()).resolves.toEqual({ ok: true })
      expect(backend.clickStatus?.()).toBe('failed')
      expect(xml()[0]).not.toContain('<action')
      await expect(show()).resolves.toEqual({ ok: true, actionAttached: true })
      expect(backend.clickStatus?.()).toBe('ready')
      expect(xml()[1]).toContain(ACTION)
      expect(portIo.writeFile).toHaveBeenCalledTimes(2)
      expect(registrations()).toHaveLength(1)
    } finally {
      await backend.dispose()
    }
  })

  it.each([false, true])(
    'ignores stale write failures and pins only the latest choice (return to A: %s)',
    async (returnToA) => {
      const gate = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      const writes: string[] = []
      const { backend, show, portIo, xml, setOrigin } = fixture(async (_path, text) => {
        writes.push(text)
        if (writes.length === 1) {
          started.resolve()
          await gate.promise
        }
      })
      try {
        const first = show()
        await started.promise
        expect(xml()).toHaveLength(0)
        setOrigin('http://127.0.0.1:4080')
        const second = show(OTHER)
        await new Promise<void>((resolve) => setImmediate(resolve))
        const pending = [first, second]
        if (returnToA) {
          setOrigin('http://127.0.0.1:3080')
          pending.push(show())
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
        expect(portIo.writeFile).toHaveBeenCalledTimes(1)
        gate.reject(new Error('stale I/O failure'))
        await Promise.all(pending)
        expect(writes).toEqual(['3080\n', returnToA ? '3080\n' : '4080\n'])
        expect(xml().filter((s) => s?.includes('<action'))).toHaveLength(1)
        await show(returnToA ? ACTION : OTHER)
        expect(portIo.writeFile).toHaveBeenCalledTimes(2)
        expect(xml().at(-1)).toContain(returnToA ? ACTION : OTHER)
      } finally {
        gate.resolve()
        await backend.dispose()
      }
    },
  )

  it('waits for an admitted port write before removing and withholds its action', async () => {
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const { backend, show, xml } = fixture(async () => {
      started.resolve()
      await gate.promise
    })
    try {
      const showing = show()
      await started.promise
      let removed = false
      const removing = backend.unregister?.().then((ok) => {
        removed = ok
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(removed).toBe(false)
      gate.resolve()
      await Promise.all([showing, removing])
      expect(removed).toBe(true)
      expect(xml()[0]).not.toContain('<action')
    } finally {
      gate.resolve()
      await backend.dispose()
    }
  })

  it('cancels queued port writes on close and waits for an in-flight write', async () => {
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const { backend, show, portIo, xml, setOrigin } = fixture(async () => {
      started.resolve()
      await gate.promise
    })
    const first = show()
    await started.promise
    setOrigin('http://127.0.0.1:4080')
    const second = show(OTHER)
    await new Promise<void>((resolve) => setImmediate(resolve))
    let closed = false
    const closing = backend.dispose().then(() => {
      closed = true
    })
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(closed).toBe(false)
    } finally {
      gate.resolve()
      await Promise.all([first, second, closing])
    }
    expect(portIo.writeFile).toHaveBeenCalledTimes(1)
    expect(xml()).toHaveLength(0)
  })
})
