// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import type {
  BackendResult,
  NotificationBackend,
  NotificationItem,
} from '../../src/host/native/backend.ts'
import { createNativeReadiness } from '../../src/host/native-readiness.ts'

const ITEM: NotificationItem = {
  deliveryId: 'test',
  title: 'Notification',
  body: '',
  tag: 'test',
  activationUrl: null,
  iconPath: null,
  targetKind: 'none',
  createdAtMs: 0,
}

function setup(kind: NotificationBackend['kind'] = 'win32-toast') {
  const probe = vi.fn<NotificationBackend['probe']>().mockResolvedValue(true)
  const show = vi.fn<NotificationBackend['show']>().mockResolvedValue({ ok: true })
  const backend = { kind, probe, show, dispose: async () => undefined }
  let now = 0
  return {
    backend,
    native: createNativeReadiness(backend, () => now),
    probe,
    show,
    advance: (ms: number) => {
      now += ms
    },
  }
}

describe('native readiness', () => {
  it('measures the default probe cooldown independently of wall clock corrections', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] })
    try {
      const t = setup('macos-osascript')
      const native = createNativeReadiness(t.backend)
      t.probe.mockResolvedValueOnce(false)
      expect((await native.ensureAvailable()).ok).toBe(false)
      vi.setSystemTime(Date.now() - 3_600_000)
      vi.advanceTimersByTime(59_999)
      expect((await native.ensureAvailable()).ok).toBe(false)
      vi.advanceTimersByTime(1)
      expect((await native.ensureAvailable()).ok).toBe(true)
      expect(t.probe).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a newer macOS display result when a stale probe completes last', async () => {
    const t = setup('macos-osascript')
    const gate = Promise.withResolvers<boolean>()
    t.probe.mockReturnValueOnce(gate.promise)
    const probing = t.native.ensureAvailable()
    await t.native.show(ITEM)
    gate.resolve(false)
    expect(await probing).toEqual({ ok: true })
    expect(t.native.snapshot().state).toBe('ready')
    expect(await t.native.ensureAvailable()).toEqual({ ok: true })
    expect(t.probe).toHaveBeenCalledOnce()
  })

  it('shares a probe and keeps retry timing separate from a successful Windows show', async () => {
    const t = setup()
    const first = Promise.withResolvers<boolean>()
    t.probe.mockReturnValueOnce(first.promise)
    expect(t.native.snapshot()).toEqual({ state: 'unchecked', reason: null })
    expect(t.probe).not.toHaveBeenCalled()
    const pending = t.native.ensureAvailable()
    expect(t.native.ensureAvailable()).toBe(pending)
    expect(t.probe).toHaveBeenCalledTimes(1)
    first.reject(new Error('transient probe failure'))
    const failedProbe = { ok: false, reason: 'probe-failed' }
    expect(await pending).toEqual(failedProbe)
    expect(await t.native.show(ITEM)).toEqual({ ok: true })
    expect(t.native.snapshot()).toEqual({ state: 'ready', reason: null })
    t.advance(59_999)
    expect(await t.native.ensureAvailable()).toEqual(failedProbe)
    expect(t.native.snapshot().state).toBe('ready')
    expect(t.probe).toHaveBeenCalledTimes(1)
    t.advance(1)
    expect(await t.native.ensureAvailable()).toEqual({ ok: true })
    expect(t.probe).toHaveBeenCalledTimes(2)
  })

  it('uses show failures and recovery without letting a cached positive probe certify readiness', async () => {
    const t = setup('linux-dbus')
    expect(await t.native.ensureAvailable()).toEqual({ ok: true })
    expect(t.native.snapshot().state).toBe('ready')
    t.show
      .mockResolvedValueOnce({ ok: false, reason: 'bus-busy' })
      .mockResolvedValueOnce({ ok: false, reason: 'bus-unavailable' })
    await t.native.show(ITEM)
    expect(t.native.snapshot().state).toBe('ready')
    await t.native.show(ITEM)
    expect(t.native.snapshot()).toEqual({ state: 'unavailable', reason: 'bus-unavailable' })
    expect(await t.native.ensureAvailable()).toEqual({ ok: true })
    expect(t.native.snapshot().state).toBe('unavailable')
    expect(await t.native.show(ITEM)).toEqual({ ok: true })
    expect(t.native.snapshot()).toEqual({ state: 'ready', reason: null })
    expect(t.probe).toHaveBeenCalledTimes(1)
  })

  it('reprobes on a Linux owner change and cools down after a failed display', async () => {
    const t = setup('linux-dbus')
    const click = vi.fn(() => 'ready')
    Object.assign(t.backend, { clickStatus: click })
    await t.native.ensureAvailable()
    click.mockReturnValue('pending')
    expect(t.native.snapshot().state).toBe('unchecked')
    expect(t.probe).toHaveBeenCalledOnce()
    await t.native.ensureAvailable()
    expect(t.probe).toHaveBeenCalledTimes(2)
    click.mockReturnValue('ready')
    t.show.mockResolvedValue({ ok: false, reason: 'notify-rejected' })
    await t.native.show(ITEM)
    expect(t.native.preferDesktop()).toBe(false)
    // An explicitly native-only user still has a display path during cooldown.
    expect((await t.native.ensureAvailable()).ok).toBe(true)
    t.advance(60_000)
    expect(t.native.preferDesktop()).toBe(true)
    expect(t.probe).toHaveBeenCalledTimes(2)
  })

  it('uses unchecked for failures that do not prove a backend-wide blocker', async () => {
    const t = setup()
    await t.native.ensureAvailable()
    t.show.mockResolvedValueOnce({ ok: false, reason: 'toast-timeout' })
    await t.native.show(ITEM)
    expect(t.native.snapshot()).toEqual({ state: 'unchecked', reason: null })
  })

  it.each([false, true])(
    'resumes macOS immediately after the newer show succeeds (late failure: %s)',
    async (late) => {
      const t = setup('macos-osascript')
      await t.native.ensureAvailable()
      const older = Promise.withResolvers<BackendResult>()
      const newer = Promise.withResolvers<BackendResult>()
      t.show.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)
      const first = t.native.show(ITEM)
      const second = t.native.show(ITEM)
      if (late) {
        newer.resolve({ ok: true })
        await second
      }
      older.resolve({ ok: false, reason: 'helper-timeout' })
      await first
      if (!late) {
        expect((await t.native.ensureAvailable()).ok).toBe(false)
        newer.resolve({ ok: true })
        await second
      }
      expect(t.native.snapshot().state).toBe('ready')
      expect(await t.native.ensureAvailable()).toEqual({ ok: true })
      expect(t.probe).toHaveBeenCalledOnce()
    },
  )

  it('does not let an older pending show certify readiness after a newer failure', async () => {
    const t = setup()
    const older = Promise.withResolvers<BackendResult>()
    t.show
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce({ ok: false, reason: 'helper-unavailable' })
    const startedFirst = t.native.show(ITEM)
    await t.native.show(ITEM)
    older.resolve({ ok: true })
    await startedFirst
    expect(t.native.snapshot()).toEqual({ state: 'unavailable', reason: 'helper-unavailable' })
  })
})
