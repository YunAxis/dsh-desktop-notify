// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import { createNotifyApi } from '../../src/host/api.ts'
import type { BackendResult, NotificationItem } from '../../src/host/native/backend.ts'
import { attach, intent, linkedStartup, pageId, setup } from './notifier-fixture.ts'

function deferredDisplay() {
  const t = setup('desktop')
  const waiting = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const display = vi.fn()
  t.backend.show.mockImplementation(
    async (item: NotificationItem, refresh?: () => string | null) => {
      waiting.resolve()
      await resume.promise
      const body = refresh ? refresh() : item.body
      if (body === null) return { ok: false, reason: 'delivery-withdrawn' }
      display(body)
      return { ok: true }
    },
  )
  return { ...t, waiting: waiting.promise, resume: resume.resolve, display }
}

describe('native delivery across asynchronous boundaries', () => {
  it.each(['unloaded', 'native-disabled', 'remote-native-blocked', 'watching-session'])(
    'stops before OS handoff when %s',
    async (reason) => {
      const t = deferredDisplay()
      const pending = t.notifier.notify(intent)
      await t.waiting
      if (reason === 'unloaded') t.dispose()
      if (reason === 'native-disabled') t.setNative(false)
      if (reason === 'remote-native-blocked') t.registry.attach(pageId, false)
      if (reason === 'watching-session') {
        t.registry.attach(pageId, true)
        t.registry.report(
          pageId,
          {
            seq: 1,
            runtime: 'desktop',
            sessionId: 'session-a',
            visibility: 'visible',
            focused: true,
            path: '/',
          },
          true,
        )
      }
      t.resume()
      const silent = reason === 'watching-session'
      expect(await pending).toEqual({
        lane: silent ? 'silent' : 'native',
        delivered: false,
        reason,
      })
      expect(t.display).not.toHaveBeenCalled()
      expect(t.hub.sendDelivery).not.toHaveBeenCalled()
      expect(t.metrics.snapshot()).toMatchObject({
        deliveries: 0,
        native: 0,
        dropped: silent ? 0 : 1,
      })
    },
  )

  it('refreshes startup copy immediately before display if integrations were turned off', async () => {
    const t = deferredDisplay()
    const pending = t.notifier.notify(linkedStartup)
    await t.waiting
    t.settings.activeIntegrations = false
    t.resume()
    expect(await pending).toMatchObject({ delivered: true })
    expect(t.display).toHaveBeenCalledExactlyOnceWith(linkedStartup.unlinkedBody)
  })

  it('keeps browser delivery independent of a stalled native probe and recovers the entire budget on rejection', async () => {
    const t = setup()
    const api = createNotifyApi({ config: t.settings, notifier: t.notifier, now: () => 100 })
    const probe = Promise.withResolvers<BackendResult>()
    t.ensureAvailable.mockReturnValue(probe.promise)
    const active = Array.from({ length: 32 }, () => t.notifier.notify(intent))
    const item = { title: 'A burst during native setup' }
    expect(api.notify(item)).toMatchObject({ queued: false, reason: 'dropped' })
    attach(t.registry, null, false)
    // A refused request must not occupy the duplicate window on a healthy lane.
    expect(api.notify(item)).toMatchObject({ queued: true, reason: '' })
    expect(t.hub.sendDelivery).toHaveBeenCalledOnce()
    probe.reject(new Error('probe lost'))
    for (const result of await Promise.all(active)) {
      expect(result).toEqual({ lane: 'native', delivered: false, reason: 'internal' })
    }
    expect(t.metrics.snapshot()).toMatchObject({ dropped: 33, deliveries: 1, browser: 1 })
    t.registry.detach(pageId)
    t.ensureAvailable.mockResolvedValue({ ok: true })
    const recovered = await Promise.all(Array.from({ length: 32 }, () => t.notifier.notify(intent)))
    expect(recovered.every((result) => result.delivered)).toBe(true)
    expect(t.backend.show).toHaveBeenCalledTimes(32)
  })

  it('bounds both producers before the shared probe and releases slots after it settles', async () => {
    const t = setup()
    const probe = Promise.withResolvers<BackendResult>()
    t.ensureAvailable.mockReturnValue(probe.promise)
    const active = Array.from({ length: 31 }, () => t.notifier.notify(intent))
    expect(t.notifier.enqueue(intent).queued).toBe(true)
    const excess = t.notifier.enqueue(intent)
    const latest = t.notifier.notify(intent)
    probe.resolve({ ok: true })
    await Promise.all(active)
    expect(excess).toEqual({
      lane: 'native',
      delivered: false,
      queued: false,
      reason: 'native-busy',
    })
    expect(await latest).toEqual({ lane: 'native', delivered: false, reason: 'native-busy' })
    expect(t.ensureAvailable).toHaveBeenCalledTimes(32)
    expect(t.allocate).toHaveBeenCalledTimes(32)
    expect(t.backend.show).toHaveBeenCalledTimes(32)
    expect(t.metrics.snapshot().dropped).toBe(2)
    expect(await t.notifier.notify(intent)).toEqual({ lane: 'native', delivered: true })
  })
})
