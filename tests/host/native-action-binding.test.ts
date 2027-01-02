// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import { createDesktopActions } from '../../src/host/desktop-actions.ts'
import type { NotificationBackend } from '../../src/host/native/backend.ts'
import { createNotifier } from '../../src/host/notifier.ts'
import type { Runtime } from '../../src/shared/contract.ts'
import { config, deepLink, intent, logger, NOW, ORIGIN, setup } from './notifier-fixture.ts'

function fixture(runtime: Runtime = 'desktop') {
  const t = setup(runtime)
  const actions = createDesktopActions(t.token)
  const show = vi.fn<NotificationBackend['show']>()
  let origin = ORIGIN
  let current = runtime
  const notifier = createNotifier({
    registry: t.registry,
    hub: t.hub,
    token: t.token,
    deepLink,
    metrics: t.metrics,
    native: { ...t.native, show },
    desktopActions: actions,
    config,
    now: () => NOW,
    log: logger,
    runtime: () => current,
    origin: () => origin,
  })
  return {
    ...t,
    notifier,
    show,
    actions,
    changeOrigin: () => {
      origin = 'http://127.0.0.1:4080'
    },
    changeRuntime: () => {
      current = runtime === 'desktop' ? 'web' : 'desktop'
    },
  }
}

describe('native activation belongs to one OS handoff', () => {
  it('retains only the ticket that reached its own toast even when another show finishes first', async () => {
    const t = fixture()
    const gate = Promise.withResolvers<void>()
    let shared: 'ready' | 'failed' = 'ready'
    Object.assign(t.backend, { clickStatus: () => shared })
    t.show
      .mockImplementationOnce(async () => {
        await gate.promise
        return { ok: true, actionAttached: true }
      })
      .mockResolvedValueOnce({ ok: true })
    const first = t.notifier.notify(intent)
    await t.notifier.notify(intent)
    const ticket = (index: number) =>
      new URL(t.show.mock.calls[index]?.[0].activationUrl ?? '').searchParams.get('t') ?? ''
    shared = 'failed'
    gate.resolve()
    await first
    expect(ticket(0)).not.toBe(ticket(1))
    expect(t.actions.lookup(ticket(0))).toBeDefined()
    expect(t.actions.lookup(ticket(1))).toBeUndefined()
  })

  it.each(['win32-toast', 'linux-dbus'])(
    'does not sign a %s action for a different live listener',
    async (kind) => {
      const t = fixture('web')
      Object.assign(t.backend, { kind })
      const issue = vi.spyOn(t.token, 'issue')
      t.changeOrigin()
      t.show.mockResolvedValue({ ok: true })
      await t.notifier.notify(intent)
      expect(issue).not.toHaveBeenCalled()
      expect(t.show.mock.calls[0]?.[0].activationUrl).toBeNull()
    },
  )

  it.each(['changeOrigin', 'changeRuntime'] as const)(
    'withdraws queued desktop actions before OS handoff on %s',
    async (change) => {
      const t = fixture()
      t.show.mockImplementationOnce(async (_, refresh) => {
        t[change]()
        return refresh?.() === null
          ? { ok: false, reason: 'delivery-withdrawn' }
          : { ok: true, actionAttached: true }
      })
      expect(await t.notifier.notify(intent)).toMatchObject({
        delivered: false,
        reason: 'activation-changed',
      })
      const uri = t.show.mock.calls[0]?.[0].activationUrl
      expect(uri).toContain('ddnw1.')
      expect(t.actions.lookup(new URL(uri ?? '').searchParams.get('t') ?? '')).toBeUndefined()
    },
  )
})
