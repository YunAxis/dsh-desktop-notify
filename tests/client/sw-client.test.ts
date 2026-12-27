// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { presentDelivery } from '../../src/client/index.ts'
import type { NotificationSound } from '../../src/client/notification-sound.ts'
import type { ShowNotificationOptions } from '../../src/client/notify.ts'
import { createNotificationWorker } from '../../src/client/sw-client.ts'
import type { Delivery } from '../../src/shared/contract.ts'

const ORIGIN = 'https://dsh.example.test'
const SCOPE = `${ORIGIN}/dnotify/`
const SCRIPT = `${SCOPE}sw.js`
const DELIVERY: Delivery = {
  deliveryId: 'd_0123456789abcdef',
  tag: 'ddn:d_0123456789abcdef',
  target: { kind: 'session', sessionId: 'example' },
  deepLink: 'https://other.example.test/',
  title: 'Completed',
  body: '',
  createdAtMs: 1,
}
const MESSAGE = {
  type: 'ddn:navigate',
  deliveryId: DELIVERY.deliveryId,
  clickId: 'c_0123456789abcdef',
  target: 'session:example',
}

class Worker extends EventTarget {
  readonly scriptURL: string
  state: ServiceWorkerState

  constructor(scriptURL = SCRIPT, state: ServiceWorkerState = 'activated') {
    super()
    this.scriptURL = scriptURL
    this.state = state
  }
}

function registration(scope = SCOPE, active: Worker | null = new Worker()) {
  return Object.assign(new EventTarget(), {
    scope,
    active,
    installing: null as Worker | null,
    waiting: null as Worker | null,
    showNotification: vi.fn<
      (_title: string, options: ShowNotificationOptions) => Promise<undefined>
    >(async () => undefined),
    getNotifications: vi.fn(async (): Promise<unknown[]> => []),
  })
}

function fixture(
  existing = registration(`${ORIGIN}/`),
  own = registration(),
  sound: () => NotificationSound = () => ({ silent: false }),
) {
  let listener: ((evt: MessageEvent) => void) | undefined
  const container = {
    getRegistration: vi.fn(async () => existing),
    register: vi.fn(async () => own),
    addEventListener: vi.fn((_event: string, callback: (event: MessageEvent) => void) => {
      listener = callback
    }),
    removeEventListener: vi.fn(() => {
      listener = undefined
    }),
  }
  const onNavigate = vi.fn()
  const worker = createNotificationWorker({
    sound,
    container: container as unknown as ServiceWorkerContainer,
    onlineTarget: new EventTarget(),
    origin: ORIGIN,
    onNavigate,
  })
  const post = (event: {
    source: Worker | null
    data?: unknown
    isTrusted?: boolean
    origin?: string
  }) => {
    listener?.({ isTrusted: true, origin: ORIGIN, data: MESSAGE, ...event } as MessageEvent)
  }
  return { worker, existing, own, container, onNavigate, post }
}

function closeable(tag: string, data?: unknown) {
  return { tag, data, close: vi.fn() }
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('notification worker registration', () => {
  it.each(['missing', 'ignored', 'unknown', 'stale', 'wrong-tag', 'denied'])(
    'keeps a successful worker display without playing when mute confirmation is %s',
    async (reason) => {
      vi.useFakeTimers()
      vi.stubGlobal('Notification', { permission: 'granted' })
      const onShown = vi.fn()
      const t = fixture(undefined, undefined, () => ({ silent: true, onShown }))
      await flush()
      t.own.getNotifications.mockImplementationOnce(async () => {
        if (reason === 'denied') throw new Error('denied')
        if (reason === 'missing') return []
        const sent = t.own.showNotification.mock.calls[0]?.[1]
        if (!sent) throw new Error('missing delivery')
        return [
          {
            tag: reason === 'wrong-tag' ? 'other' : sent.tag,
            data: reason === 'stale' ? { ...sent.data, clickId: 'c_0123456789abcdef' } : sent.data,
            silent: reason === 'unknown' ? null : reason !== 'ignored',
          },
        ]
      })
      expect(await t.worker.show(DELIVERY)).toEqual({ shown: true })
      await flush()
      expect(onShown).not.toHaveBeenCalled()
      expect(t.own.showNotification).toHaveBeenCalledOnce()
      expect(t.own.getNotifications).toHaveBeenCalledExactlyOnceWith({ tag: DELIVERY.tag })
      t.worker.dispose()
    },
  )

  it.each(['shutdown', 'dispose', 'disabled', 'denied', 'late'])(
    'does not hold up delivery or replay a pending mute check after %s',
    async (reason) => {
      vi.useFakeTimers()
      vi.stubGlobal('Notification', { permission: 'granted' })
      const onShown = vi.fn()
      const t = fixture(undefined, undefined, () => ({ silent: true, onShown }))
      await flush()
      let enabled = true
      const check = Promise.withResolvers<unknown[]>()
      t.own.getNotifications.mockImplementationOnce(() => check.promise)
      expect(await t.worker.show(DELIVERY, () => enabled)).toEqual({ shown: true })
      expect(onShown).not.toHaveBeenCalled()
      expect(t.own.getNotifications).toHaveBeenCalledOnce()
      if (reason === 'shutdown') await t.worker.closeNotifications()
      if (reason === 'dispose') t.worker.dispose()
      if (reason === 'disabled') enabled = false
      if (reason === 'denied') vi.stubGlobal('Notification', { permission: 'denied' })
      if (reason === 'late') vi.setSystemTime(Date.now() + 30_000)
      check.resolve([t.own.showNotification.mock.calls[0]?.[1]])
      await flush()
      expect(onShown).not.toHaveBeenCalled()
      t.worker.dispose()
    },
  )

  it.each(['resolve', 'reject'])(
    'cancels a show after site permission is revoked (%s)',
    async (finish) => {
      vi.useFakeTimers()
      const permission = { permission: 'granted' }
      vi.stubGlobal('Notification', permission)
      const onShown = vi.fn()
      const t = fixture(undefined, undefined, () => ({ silent: true, onShown }))
      await flush()
      const result = Promise.withResolvers<undefined>()
      t.own.showNotification.mockImplementationOnce(() => result.promise)
      const pending = t.worker.show(DELIVERY)
      permission.permission = 'denied'
      if (finish === 'reject') result.reject(new Error('permission revoked'))
      else result.resolve(undefined)
      expect(await pending).toEqual({ shown: false, reason: 'cancelled' })
      expect(t.own.getNotifications).toHaveBeenCalledTimes(finish === 'resolve' ? 1 : 0)
      expect(onShown).not.toHaveBeenCalled()
      t.worker.dispose()
    },
  )

  it('reads sound after activation, and only plays a preset on successful display', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('Notification', { permission: 'granted' })
    const onShown = vi.fn()
    let sound: NotificationSound = { silent: false }
    const t = fixture(undefined, undefined, () => sound)
    const pending = t.worker.show(DELIVERY)
    sound = { silent: true }
    await flush()
    expect(await pending).toEqual({ shown: true })
    expect(t.own.showNotification).toHaveBeenCalledWith(
      'Completed',
      expect.objectContaining({ silent: true }),
    )
    expect(t.own.getNotifications).not.toHaveBeenCalled()
    sound = { silent: true, onShown }
    t.own.showNotification.mockRejectedValueOnce(new Error('failed'))
    expect(await t.worker.show(DELIVERY)).toMatchObject({ shown: false })
    expect(onShown).not.toHaveBeenCalled()
    expect(t.own.getNotifications).not.toHaveBeenCalled()
    t.own.getNotifications.mockImplementationOnce(async () => [
      t.own.showNotification.mock.calls.at(-1)?.[1],
    ])
    expect(await t.worker.show(DELIVERY)).toEqual({ shown: true })
    await flush()
    expect(onShown).toHaveBeenCalledOnce()
    expect(t.own.getNotifications).toHaveBeenCalledExactlyOnceWith({ tag: DELIVERY.tag })
    const late = Promise.withResolvers<undefined>()
    t.own.showNotification.mockImplementationOnce(() => late.promise)
    const cancelled = t.worker.show(DELIVERY)
    await t.worker.closeNotifications()
    late.resolve(undefined)
    expect(await cancelled).toEqual({ shown: false, reason: 'cancelled' })
    expect(onShown).toHaveBeenCalledOnce()
    t.worker.dispose()
  })

  it('registers and shows through the exact plugin scope, never the root registration', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('Notification', { permission: 'granted' })
    const t = fixture()
    const shown = t.worker.show(DELIVERY)
    await flush()

    expect(t.container.getRegistration).toHaveBeenCalledWith(SCOPE)
    expect(t.container.register).toHaveBeenCalledWith(SCRIPT, { scope: SCOPE })
    expect(await shown).toEqual({ shown: true })
    expect(t.existing.showNotification).not.toHaveBeenCalled()
    expect(t.own.getNotifications).not.toHaveBeenCalled()
    expect(t.own.showNotification).toHaveBeenCalledWith(
      'Completed',
      expect.objectContaining({
        silent: false,
        data: expect.objectContaining({ deepLink: `${ORIGIN}/#dsh-notify=session%3Aexample` }),
      }),
    )
    expect(vi.getTimerCount()).toBe(0)
    t.worker.dispose()
  })

  it('rechecks the local opt-out after waiting for the worker to activate', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('Notification', { permission: 'granted' })
    const installing = new Worker(SCRIPT, 'installing')
    const own = registration(SCOPE, null)
    own.installing = installing
    const t = fixture(undefined, own)
    let enabled = true
    const shown = t.worker.show(DELIVERY, () => enabled)
    await flush()
    enabled = false
    own.installing = null
    own.active = installing
    installing.state = 'activated'
    installing.dispatchEvent(new Event('statechange'))
    expect(await shown).toEqual({ shown: false, reason: 'show-failed' })
    expect(own.showNotification).not.toHaveBeenCalled()
    t.worker.dispose()
  })

  it('does not replace a different script at the plugin scope or use its notifications', async () => {
    vi.useFakeTimers()
    const t = fixture(registration(SCOPE, new Worker(`${SCOPE}other.js`)))
    const shown = t.worker.show(DELIVERY)
    await vi.advanceTimersByTimeAsync(3_000)

    expect(await shown).toEqual({ shown: false, reason: 'show-failed' })
    expect(t.container.register).not.toHaveBeenCalled()
    expect(t.existing.showNotification).not.toHaveBeenCalled()
    await t.worker.closeNotifications()
    expect(t.existing.getNotifications).not.toHaveBeenCalled()
    t.worker.dispose()
  })

  it('waits for activation and resolves pending work on dispose without leaking listeners', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('Notification', { permission: 'granted' })
    const installing = new Worker(SCRIPT, 'installing')
    const own = registration(SCOPE, null)
    own.installing = installing
    const t = fixture(undefined, own)
    const shown = t.worker.show(DELIVERY)
    await flush()
    expect(own.showNotification).not.toHaveBeenCalled()
    own.installing = null
    own.active = installing
    installing.state = 'activated'
    installing.dispatchEvent(new Event('statechange'))
    expect(await shown).toEqual({ shown: true })
    expect(vi.getTimerCount()).toBe(0)

    own.active = null
    const late = t.worker.show(DELIVERY)
    t.worker.dispose()
    expect(await late).toEqual({ shown: false, reason: 'show-failed' })
    expect(t.container.removeEventListener).toHaveBeenCalledWith('message', expect.any(Function))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('accepts internal navigation only from the active worker for this scope', async () => {
    vi.useFakeTimers()
    const t = fixture()
    await flush()
    t.post({ source: t.existing.active })
    t.post({ source: new Worker(SCRIPT) })
    t.post({ source: t.own.active, isTrusted: false })
    t.post({ source: t.own.active, origin: 'https://other.example.test' })
    t.post({ source: t.own.active, data: { ...MESSAGE, clickId: 'invalid' } })
    t.post({ source: t.own.active, data: { ...MESSAGE, target: 'none' } })
    expect(t.onNavigate).not.toHaveBeenCalled()

    t.post({ source: t.own.active })
    expect(t.onNavigate).toHaveBeenCalledExactlyOnceWith({
      message: MESSAGE,
      target: DELIVERY.target,
    })
    t.worker.dispose()
    t.post({ source: t.own.active })
    expect(t.onNavigate).toHaveBeenCalledTimes(1)
  })

  it.each(['activation', 'show'])(
    'does not retire the lane when shutdown interrupts %s',
    async (phase) => {
      vi.useFakeTimers()
      vi.stubGlobal('Notification', { permission: 'granted' })
      const t = fixture(
        undefined,
        registration(SCOPE, phase === 'activation' ? null : new Worker()),
      )
      await flush()
      const result = Promise.withResolvers<undefined>()
      t.own.showNotification.mockImplementation(() => result.promise)
      const onUnavailable = vi.fn()
      const pending = presentDelivery(
        'web',
        DELIVERY,
        {
          active: 0,
          closeAll: vi.fn(),
          show: () => ({ shown: false, reason: 'show-failed' }),
        },
        onUnavailable,
        t.worker,
      )
      await t.worker.closeNotifications()
      if (phase === 'show') result.reject(new Error('worker stopped'))
      await pending
      expect(t.own.showNotification).toHaveBeenCalledTimes(phase === 'show' ? 1 : 0)
      expect(onUnavailable).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      t.worker.dispose()
    },
  )

  it.each(['shutdown', 'opt-out'])(
    'only dismisses the interrupted show after %s',
    async (cause) => {
      vi.useFakeTimers()
      vi.stubGlobal('Notification', { permission: 'granted' })
      const t = fixture()
      await flush()
      let enabled = true
      const result = Promise.withResolvers<undefined>()
      t.own.showNotification.mockImplementationOnce(() => result.promise)
      const pending = t.worker.show(DELIVERY, () => enabled)
      if (cause === 'shutdown') await t.worker.closeNotifications()
      else enabled = false
      const data = t.own.showNotification.mock.calls[0]?.[1].data
      if (!data) throw new Error('missing notification data')
      const late = closeable(DELIVERY.tag, data)
      const replacement = closeable(DELIVERY.tag, { ...data, clickId: 'c_1111111111111111' })
      const nextId = 'd_1111111111111111'
      const next = closeable(`ddn:${nextId}`, { ...data, deliveryId: nextId })
      t.own.getNotifications.mockResolvedValue([late, next, replacement])
      result.resolve(undefined)
      expect(await pending).toEqual({ shown: false, reason: 'cancelled' })
      expect(late.close).toHaveBeenCalledOnce()
      expect(next.close).not.toHaveBeenCalled()
      expect(replacement.close).not.toHaveBeenCalled()
      t.worker.dispose()
    },
  )

  it('continues shutdown cleanup when one persistent notification refuses to close', async () => {
    vi.useFakeTimers()
    const t = fixture()
    await flush()
    const first = closeable(DELIVERY.tag, { ...MESSAGE, deepLink: ORIGIN })
    first.close.mockImplementationOnce(() => {
      throw new Error('close failed')
    })
    const deliveryId = 'd_1111111111111111'
    const next = closeable(`ddn:${deliveryId}`, { ...MESSAGE, deliveryId, deepLink: ORIGIN })
    t.own.getNotifications.mockResolvedValue([first, next])
    await t.worker.closeNotifications()
    expect(first.close).toHaveBeenCalledOnce()
    expect(next.close).toHaveBeenCalledOnce()
    t.worker.dispose()
  })

  it('only closes notifications with matching plugin tags and data', async () => {
    vi.useFakeTimers()
    const t = fixture()
    await flush()
    const data = { ...MESSAGE, deepLink: `${ORIGIN}/#dsh-notify=session%3Aexample` }
    const ours = closeable(DELIVERY.tag, data)
    const other = closeable('other', data)
    const differentId = closeable('ddn:d_0000000000000000', data)
    t.own.getNotifications.mockResolvedValue([ours, other, differentId])

    await t.worker.closeNotifications()
    expect(ours.close).toHaveBeenCalledOnce()
    expect(other.close).not.toHaveBeenCalled()
    expect(differentId.close).not.toHaveBeenCalled()
    expect(t.existing.getNotifications).not.toHaveBeenCalled()
    t.worker.dispose()
  })
})
