// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { presentDelivery } from '../../src/client/index.ts'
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
    showNotification: vi.fn(async () => undefined),
    getNotifications: vi.fn(async (): Promise<unknown[]> => []),
  })
}

function fixture(existing = registration(`${ORIGIN}/`), own = registration()) {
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
    expect(t.own.showNotification).toHaveBeenCalledWith(
      'Completed',
      expect.objectContaining({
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

  it('dismisses only the late delivery if a show succeeds after shutdown', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('Notification', { permission: 'granted' })
    const t = fixture()
    await flush()
    const result = Promise.withResolvers<undefined>()
    t.own.showNotification.mockImplementation(() => result.promise)
    const pending = t.worker.show(DELIVERY)
    await t.worker.closeNotifications()
    const data = { ...MESSAGE, deepLink: `${ORIGIN}/#dsh-notify=session%3Aexample` }
    const late = closeable(DELIVERY.tag, data)
    const nextId = 'd_1111111111111111'
    const next = closeable(`ddn:${nextId}`, { ...data, deliveryId: nextId })
    t.own.getNotifications.mockResolvedValue([late, next])
    result.resolve(undefined)
    expect(await pending).toEqual({ shown: false, reason: 'cancelled' })
    expect(late.close).toHaveBeenCalledOnce()
    expect(next.close).not.toHaveBeenCalled()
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
