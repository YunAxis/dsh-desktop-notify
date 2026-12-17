// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  readPermissionState,
  requestNotificationPermission,
  watchPermission,
} from '../../src/client/permission-state.ts'

const cleanups: (() => void)[] = []

function stubPage(
  options: {
    readonly secure?: boolean
    readonly query?: () => Promise<EventTarget>
    readonly permission?: NotificationPermission
  } = {},
) {
  const status = new EventTarget()
  const query = vi.fn(options.query ?? (async () => status))
  const window = Object.assign(new EventTarget(), { isSecureContext: options.secure ?? true })
  const document = new EventTarget()
  const notification = { permission: options.permission ?? 'default', requestPermission: vi.fn() }
  vi.stubGlobal('Notification', notification)
  vi.stubGlobal('navigator', { permissions: { query } })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', document)
  const subscribe = (listener: Parameters<typeof watchPermission>[0]): (() => void) => {
    const unsubscribe = watchPermission(listener)
    cleanups.push(unsubscribe)
    return unsubscribe
  }
  return { status, query, window, document, notification, subscribe }
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('notification permission state', () => {
  it('reports only the live API, with insecure context taking precedence', () => {
    const { notification, query, subscribe } = stubPage({ secure: false })
    notification.permission = 'granted'
    expect(readPermissionState()).toBe('insecure')
    const listener = vi.fn()
    subscribe(listener)
    expect(listener).toHaveBeenCalledWith('insecure')
    expect(query).not.toHaveBeenCalled()
    vi.stubGlobal('Notification', undefined)
    expect(readPermissionState()).toBe('insecure')
    vi.stubGlobal('window', { isSecureContext: true })
    expect(readPermissionState()).toBe('unsupported')
    vi.stubGlobal('Notification', notification)
    for (const state of ['default', 'denied', 'granted'] as const) {
      notification.permission = state
      expect(readPermissionState()).toBe(state)
    }
  })

  it('shares a watcher; permission changes, focus and page restoration read the live browser', async () => {
    const { status, window, document, notification, query, subscribe } = stubPage()
    const attached = vi.spyOn(status, 'addEventListener')
    const removed = vi.spyOn(status, 'removeEventListener')
    const removeFocus = vi.spyOn(window, 'removeEventListener')
    const removeVisibility = vi.spyOn(document, 'removeEventListener')
    const first = vi.fn()
    const second = vi.fn()
    const offFirst = subscribe(first)
    const offSecond = subscribe(second)
    expect(first.mock.calls).toEqual([['default']])
    expect(second.mock.calls).toEqual([['default']])
    await vi.waitFor(() => expect(attached).toHaveBeenCalledWith('change', expect.any(Function)))
    expect(query).toHaveBeenCalledTimes(1)

    notification.permission = 'granted'
    status.dispatchEvent(new Event('change'))
    window.dispatchEvent(new Event('focus'))
    notification.permission = 'default'
    window.dispatchEvent(new Event('pageshow'))
    notification.permission = 'denied'
    document.dispatchEvent(new Event('visibilitychange'))
    expect(first.mock.calls).toEqual([['default'], ['granted'], ['default'], ['denied']])
    expect(second.mock.calls).toEqual(first.mock.calls)

    offFirst()
    expect(removed).not.toHaveBeenCalled()
    offSecond()
    expect(removed).toHaveBeenCalledWith('change', expect.any(Function))
    expect(removeFocus).toHaveBeenCalledWith('focus', expect.any(Function))
    expect(removeFocus).toHaveBeenCalledWith('pageshow', expect.any(Function))
    expect(removeVisibility).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
  })

  it('does not attach a stale PermissionStatus after teardown and resubscription', async () => {
    const staleQuery = Promise.withResolvers<EventTarget>()
    const { query, subscribe } = stubPage({ query: () => staleQuery.promise })
    const stale = new EventTarget()
    const fresh = new EventTarget()
    const attachedStale = vi.spyOn(stale, 'addEventListener')
    const attachedFresh = vi.spyOn(fresh, 'addEventListener')
    const off = subscribe(vi.fn())
    off()
    query.mockResolvedValueOnce(fresh)
    const freshListener = vi.fn()
    subscribe(freshListener)
    await vi.waitFor(() => expect(attachedFresh).toHaveBeenCalledTimes(1))
    staleQuery.resolve(stale)
    await staleQuery.promise
    await Promise.resolve()
    expect(attachedStale).not.toHaveBeenCalled()
    expect(freshListener.mock.calls).toEqual([['default']])
  })

  it('falls back to browser page events when the permissions descriptor is unsupported', async () => {
    const { window, notification, query, subscribe } = stubPage({
      query: () => Promise.reject(new Error('notifications descriptor unsupported')),
    })
    const listener = vi.fn()
    subscribe(listener)
    await Promise.resolve()
    notification.permission = 'granted'
    window.dispatchEvent(new Event('focus'))
    expect(listener.mock.calls).toEqual([['default'], ['granted']])
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('requests once during concurrent user actions and publishes only the live result', async () => {
    const { notification, subscribe } = stubPage()
    const result = Promise.withResolvers<NotificationPermission>()
    notification.requestPermission.mockReturnValue(result.promise)
    const listener = vi.fn()
    subscribe(listener)
    expect(notification.requestPermission).not.toHaveBeenCalled()

    const first = requestNotificationPermission()
    const second = requestNotificationPermission()
    expect(notification.requestPermission).toHaveBeenCalledTimes(1)
    notification.permission = 'denied'
    result.resolve('granted')
    await expect(Promise.all([first, second])).resolves.toEqual(['denied', 'denied'])
    expect(listener.mock.calls).toEqual([['default'], ['denied']])

    await expect(requestNotificationPermission()).resolves.toBe('denied')
    expect(notification.requestPermission).toHaveBeenCalledTimes(1)
  })

  it('skips native prompts for insecure or unsupported contexts', async () => {
    const { notification } = stubPage({ secure: false })
    await expect(requestNotificationPermission()).resolves.toBe('insecure')
    expect(notification.requestPermission).not.toHaveBeenCalled()
    vi.stubGlobal('window', { isSecureContext: true })
    vi.stubGlobal('Notification', undefined)
    await expect(requestNotificationPermission()).resolves.toBe('unsupported')
  })
})
