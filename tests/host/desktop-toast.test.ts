// SPDX-License-Identifier: GPL-3.0-or-later

import { describe, expect, it } from 'vitest'
import type { NotificationItem } from '../../src/host/native/backend.ts'
import {
  createWin32ToastBackend,
  type ProcessOutcome,
  type ProcessRequest,
} from '../../src/host/native/win32-toast.ts'
import { createNativeReadiness, desktopClick } from '../../src/host/native-readiness.ts'

const ticket = 'e'.repeat(64)
const identity = 'YunAxis.DSH.DesktopNotify'
const registration = {
  executable: 'C:\\Plugin With Spaces\\desktop-activator.exe',
  directory: 'C:\\Local\\desktop-clicks',
  icon: 'C:\\Plugin With Spaces\\deepseek-whale.png',
}
const item: NotificationItem = {
  deliveryId: 'd_0022446688aaccee',
  title: '完成 & <测试>',
  body: '会话 “测试”',
  tag: 'ddn:d_0022446688aaccee',
  activationUrl: null,
  iconPath: null,
  targetKind: 'session',
  createdAtMs: Date.now(),
  desktopTicket: ticket,
}

function setup(
  fail = '',
  setting: string | (() => string) = 'Enabled',
  onShow?: () => Promise<ProcessOutcome> | undefined,
  now = () => 0,
) {
  const requests: ProcessRequest[] = []
  const backend = createWin32ToastBackend({
    platform: 'win32',
    desktop: registration,
    now,
    processes: {
      async run(request) {
        requests.push(request)
        const result = request.stdin && onShow?.()
        if (result) return result
        if (request.args.includes(fail)) return { kind: 'exit', code: 1, stdout: '' }
        return {
          kind: 'ok',
          code: 0,
          stdout: request.args.includes('-Probe')
            ? typeof setting === 'string'
              ? setting
              : setting()
            : 'ok',
        }
      },
    },
  })
  return { requests, backend }
}

describe('durable Windows session toast', () => {
  it('registers once, passes only a digest in foreground XML, and preserves history across normal shutdown', async () => {
    const { requests, backend } = setup()
    try {
      expect(await Promise.all([backend.prepareDesktop?.(), backend.prepareDesktop?.()])).toEqual([
        true,
        true,
      ])
      expect(requests.filter((r) => r.args.includes('--register'))).toEqual([
        expect.objectContaining({
          file: registration.executable,
          args: ['--register', registration.directory, registration.icon],
        }),
      ])
      expect((await backend.show(item)).ok).toBe(true)
      const show = requests.find((r) => r.stdin)
      expect(show?.args).toContain(identity)
      expect(show?.args).toContain('-ExpiresAt')
      expect(show?.args).toContain('ddn-sessions')
      expect(show?.args.join(' ')).not.toContain(ticket)
      expect(show?.stdin).toContain(`activationType="foreground" launch="${ticket}"`)
      expect(show?.stdin).toContain('完成 &amp; &lt;测试&gt;')
      expect(show?.stdin).not.toMatch(/ddn1\.|https?:|dsh:|protocol/)
      expect(backend.clickStatus?.()).toBe('ready')
      expect(desktopClick(backend)).toBe('action')
      expect(await backend.clearHistory?.()).toBe(true)
      expect(
        requests.some((r) => r.args.includes('-Clear') || r.args.includes('--unregister')),
      ).toBe(false)
    } finally {
      await backend.dispose()
    }
  })

  it('accepts an uninitialized setting but refuses foreign registration, missing shell or invalid ticket', async () => {
    for (const fail of ['--register', 'query', '-Probe', '']) {
      const { requests, backend } = setup(fail, '')
      try {
        expect(await backend.prepareDesktop?.()).toBe(!fail)
        for (const bad of [
          { desktopTicket: '../path' },
          { targetKind: 'none' as const },
          { activationUrl: 'dsh://open' },
        ]) {
          expect((await backend.show({ ...item, ...bad })).ok).toBe(false)
        }
        expect(requests.some((r) => r.stdin)).toBe(false)
      } finally {
        await backend.dispose()
      }
    }
  })

  it('distinguishes a working click registration from the Windows display setting', async () => {
    const { backend } = setup('', 'DisabledForApplication')
    const state = createNativeReadiness(backend, Date.now)
    try {
      expect(await backend.prepareDesktop?.()).toBe(true)
      expect(backend.clickStatus?.()).toBe('ready')
      expect(state.snapshot().state).toBe('unavailable')
      await state.show(item)
      expect(state.snapshot().state).toBe('ready')
    } finally {
      await backend.dispose()
    }
  })

  it('rechecks disabled display after cooldown without registering the COM class again', async () => {
    let now = 0
    let state = 'DisabledForUser'
    const { backend, requests } = setup(
      '',
      () => state,
      undefined,
      () => now,
    )
    try {
      await backend.prepareDesktop?.()
      expect(backend.desktopAlertsDisabled?.()).toBe(true)
      state = 'Enabled'
      now += 1000
      await backend.prepareDesktop?.()
      expect(backend.desktopAlertsDisabled?.()).toBe(true)
      now += 60000
      await Promise.all([backend.prepareDesktop?.(), backend.prepareDesktop?.()])
      expect(backend.desktopAlertsDisabled?.()).toBe(false)
      expect(requests.filter((r) => r.args.includes('--register'))).toHaveLength(1)
      expect(requests.filter((r) => r.args.includes('-Probe'))).toHaveLength(2)
    } finally {
      await backend.dispose()
    }
  })

  it('keeps newer display evidence when an older toast finishes last', async () => {
    const first = Promise.withResolvers<ProcessOutcome>()
    const entered = Promise.withResolvers<void>()
    let count = 0
    const { backend } = setup('', 'Enabled', () => {
      if (++count === 1) {
        entered.resolve()
        return first.promise
      }
      return undefined
    })
    try {
      await backend.prepareDesktop?.()
      const earlier = backend.show(item)
      await entered.promise
      expect(await backend.show(item)).toEqual({ ok: true })
      first.resolve({ kind: 'exit', code: 4, stdout: 'DisabledForUser' })
      expect((await earlier).ok).toBe(false)
      expect(backend.desktopAlertsDisabled?.()).toBe(false)
      expect(backend.describe?.().lastError).toBeNull()
    } finally {
      first.resolve({ kind: 'ok', code: 0, stdout: 'shown' })
      await backend.dispose()
    }
  })

  it('retires a suppressed show after a later permission probe, without claiming display', async () => {
    let now = 0
    const { backend } = setup(
      '',
      'Enabled',
      async () => ({ kind: 'exit', code: 4, stdout: 'DisabledForUser' }),
      () => now,
    )
    const state = createNativeReadiness(backend, () => now)
    try {
      await backend.prepareDesktop?.()
      await state.show(item)
      expect(state.snapshot().state).toBe('unavailable')
      now += 60000
      await backend.prepareDesktop?.()
      expect(state.snapshot()).toEqual({ state: 'unchecked', reason: null })
      expect(backend.describe?.().lastError).toBeNull()
    } finally {
      await backend.dispose()
    }
  })

  it('updates stale diagnostics on a suppressed show without retrying the same toast', async () => {
    let disabled = true
    const { backend, requests } = setup('', 'Enabled', () =>
      disabled
        ? Promise.resolve({ kind: 'exit', code: 4, stdout: 'DisabledForUser\r\n' })
        : undefined,
    )
    try {
      await backend.prepareDesktop?.()
      expect(await backend.show(item)).toEqual({ ok: false, reason: 'toast-disabled' })
      expect(backend.describe?.().setting).toBe('DisabledForUser')
      expect(requests.filter((r) => r.stdin)).toHaveLength(1)
      disabled = false
      expect((await backend.show(item)).ok).toBe(true)
      expect(backend.describe?.().setting).toBe('Enabled')
    } finally {
      await backend.dispose()
    }
  })

  it('drains an admitted desktop show before uninstall clears its history', async () => {
    const entered = Promise.withResolvers<void>()
    const running = Promise.withResolvers<ProcessOutcome>()
    const { backend, requests } = setup('', 'Enabled', () => {
      entered.resolve()
      return running.promise
    })
    try {
      await backend.prepareDesktop?.()
      const show = backend.show(item)
      await entered.promise
      const uninstall = backend.unregisterDesktop?.()
      await new Promise<void>((resolve) => setImmediate(resolve))
      const premature = requests.some((r) => r.args.includes('--unregister'))
      running.resolve({ kind: 'ok', code: 0, stdout: 'shown' })
      await show
      expect(await uninstall).toBe(true)
      expect(premature).toBe(false)
    } finally {
      running.resolve({ kind: 'ok', code: 0, stdout: 'shown' })
      await backend.dispose()
    }
  })

  it('clears only the owned history on explicit removal and prevents late re-registration', async () => {
    for (const fail of ['--unregister', '']) {
      const { requests, backend } = setup(fail)
      try {
        expect(await backend.prepareDesktop?.()).toBe(true)
        expect(await backend.unregisterDesktop?.()).toBe(!fail)
        expect(await backend.prepareDesktop?.()).toBe(false)
        expect((await backend.show(item)).ok).toBe(false)
        expect(
          requests.filter(
            (r) =>
              r.args.includes('-Clear') &&
              r.args.includes(identity) &&
              r.args.includes('ddn-sessions'),
          ),
        ).toHaveLength(fail ? 0 : 1)
      } finally {
        await backend.dispose()
      }
    }
  })
})
