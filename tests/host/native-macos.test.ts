// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import type { NotificationItem } from '../../src/host/native/backend.ts'
import { createMacOSBackend } from '../../src/host/native/macos-notify.ts'
import {
  createSpawnRunner,
  type NativeProcessRunner,
  type ProcessOutcomeKind,
} from '../../src/host/native/process-runner.ts'
import { createNativeReadiness, desktopClick } from '../../src/host/native-readiness.ts'

const ITEM: NotificationItem = {
  deliveryId: 'delivery',
  title: '🔔 工作区 "Docs"',
  body: "first line\n' $HOME \\ second line",
  tag: 'ddn:delivery',
  targetKind: 'session',
  activationUrl: 'http://127.0.0.1:3000/dnotify/activate?t=private',
  iconPath: '/private/icon.png',
  createdAtMs: 1,
}

function fixture(kind: ProcessOutcomeKind = 'ok') {
  const available = vi.fn(() => true)
  const run = vi.fn<NativeProcessRunner['run']>().mockResolvedValue({
    kind,
    code: kind === 'ok' ? 0 : 1,
    stdout: 'private',
  })
  const backend = createMacOSBackend({ run }, available)
  let now = 0
  const native = createNativeReadiness(backend, () => now)
  return {
    native,
    run,
    available,
    backend,
    advance(ms: number) {
      now += ms
    },
  }
}

describe('macOS Desktop fallback', () => {
  it('does not spawn for a withdrawn display or turn it into a backend failure', async () => {
    const t = fixture()
    await t.native.ensureAvailable()
    expect(await t.native.show(ITEM, () => null)).toEqual({
      ok: false,
      reason: 'delivery-withdrawn',
    })
    expect(
      await t.native.show(ITEM, () => {
        throw new Error('disposed')
      }),
    ).toEqual({ ok: false, reason: 'delivery-withdrawn' })
    expect(t.run).not.toHaveBeenCalled()
    expect(t.native.snapshot().state).toBe('ready')
    expect(await t.native.show(ITEM, () => 'refreshed')).toEqual({ ok: true })
    expect(t.run.mock.calls[0]?.[0].stdin).toContain('refreshed')
  })

  it.skipIf(process.platform !== 'darwin')(
    'decodes the actual stdin payload in macOS JavaScript for Automation',
    async () => {
      const runner = createSpawnRunner()
      let output = ''
      const backend = createMacOSBackend({
        async run(request, signal) {
          // Exercise the system interpreter and Foundation. Capture the call
          // instead of posting a notification to the developer's desktop.
          const script = `
          var captured
          function capture(body, options) { captured = { title: options.withTitle, body: body } }
          function runDisplay(Application) {
            ${request.args[3]}
          }
          runDisplay({currentApplication: function () { return { displayNotification: capture } }})
          JSON.stringify(captured)
        `
          const result = await runner.run(
            { ...request, args: [...request.args.slice(0, 3), script] },
            signal,
          )
          output = result.stdout
          return result
        },
      })
      try {
        expect(await backend.probe()).toBe(true)
        expect(await backend.show(ITEM)).toEqual({ ok: true })
        expect(JSON.parse(output)).toEqual({ title: ITEM.title, body: ITEM.body })
      } finally {
        await backend.dispose()
      }
    },
  )

  it('probes without launching a helper and never advertises click support', async () => {
    const t = fixture()
    expect(desktopClick(t.backend)).toBe('display')
    expect(t.native.snapshot().state).toBe('unchecked')
    expect(t.available).not.toHaveBeenCalled()
    t.available.mockReturnValue(false)
    expect(await t.native.ensureAvailable()).toEqual({ ok: false, reason: 'helper-unavailable' })
    expect(t.run).not.toHaveBeenCalled()
    await t.backend.dispose()
  })

  it('sends only the title and body through stdin, with fixed executable and program', async () => {
    const t = fixture()
    expect(await t.native.ensureAvailable()).toEqual({ ok: true })
    expect(t.backend.unavailable?.()).toBeNull()
    expect(t.run).not.toHaveBeenCalled()
    expect(await t.native.show(ITEM)).toEqual({ ok: true })
    await t.native.show({ ...ITEM, title: 'Another', body: '' })
    const request = t.run.mock.calls[0]?.[0]
    expect(request?.file).toBe('/usr/bin/osascript')
    expect(request?.args.slice(0, 3)).toEqual(['-l', 'JavaScript', '-e'])
    expect(request?.args[3]).toContain('displayNotification')
    expect(request?.args).toEqual(t.run.mock.calls[1]?.[0].args)
    expect(request?.timeoutMs).toBeLessThanOrEqual(2000)
    expect(JSON.parse(request?.stdin ?? '')).toEqual({ title: ITEM.title, body: ITEM.body })
    expect(JSON.stringify(request)).not.toContain('private')
    await t.backend.dispose()
  })

  it('refuses empty or invalid text before launching anything', async () => {
    const t = fixture()
    expect(await t.backend.show({ ...ITEM, title: ' ', body: '' })).toMatchObject({
      reason: 'text-empty',
    })
    expect(await t.backend.show({ ...ITEM, body: 'a\0b' })).toMatchObject({
      reason: 'text-invalid',
    })
    expect(t.run).not.toHaveBeenCalled()
    await t.backend.dispose()
  })

  it.each([
    ['timeout', 'helper-timeout'],
    ['error', 'helper-failed'],
    ['exit', 'helper-failed'],
  ] as const)('backs off on %s and probes again only on demand', async (kind, reason) => {
    const t = fixture(kind)
    await t.native.ensureAvailable()
    expect(await t.native.show(ITEM)).toEqual({ ok: false, reason })
    t.advance(59_999)
    expect(await t.native.ensureAvailable()).toEqual({ ok: false, reason })
    expect(t.native.snapshot()).toEqual({ state: 'unavailable', reason })
    expect(t.run).toHaveBeenCalledOnce()
    t.advance(1)
    expect(t.available).toHaveBeenCalledOnce()
    expect(await t.native.ensureAvailable()).toEqual({ ok: true })
    expect(t.available).toHaveBeenCalledTimes(2)
    await t.backend.dispose()
  })

  it('keeps error details private and treats saturation as temporary', async () => {
    const t = fixture('overloaded')
    await t.native.ensureAvailable()
    expect(await t.native.show(ITEM)).toEqual({ ok: false, reason: 'helper-busy' })
    expect(t.native.snapshot().state).toBe('ready')
    t.run.mockRejectedValueOnce(new Error(ITEM.body))
    expect(await t.native.show(ITEM)).toEqual({ ok: false, reason: 'helper-failed' })
    await t.backend.dispose()
  })

  it('bounds concurrent helpers, cancels them at shutdown and rejects late work', async () => {
    const t = fixture()
    t.run.mockImplementation(
      (_request, signal) =>
        new Promise((resolve) => {
          signal.addEventListener(
            'abort',
            () => resolve({ kind: 'cancelled', code: null, stdout: '' }),
            { once: true },
          )
        }),
    )
    const active = Array.from({ length: 3 }, () => t.backend.show(ITEM))
    expect(await t.backend.show(ITEM)).toEqual({ ok: false, reason: 'helper-busy' })
    await t.backend.dispose()
    expect(await Promise.all(active)).toEqual(Array(3).fill({ ok: false, reason: 'disposed' }))
    expect(await t.backend.probe()).toBe(false)
    expect(await t.backend.show(ITEM)).toEqual({ ok: false, reason: 'disposed' })
    expect(t.run).toHaveBeenCalledTimes(3)
  })
})
