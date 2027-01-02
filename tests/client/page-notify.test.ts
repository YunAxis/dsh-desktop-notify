// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import {
  createPageNotifier,
  type PageNotificationCtor,
  pageLaneUnavailable,
} from '../../src/client/page-notify.ts'
import type { Delivery } from '../../src/shared/contract.ts'

const delivery: Delivery = {
  deliveryId: 'd_0123456789abcdef',
  target: { kind: 'session', sessionId: 'session-a' },
  title: '回复已完成',
  body: '当前会话的本轮回复已完成。',
  tag: 'ddn:d_0123456789abcdef',
  createdAtMs: 1,
  deepLink: 'http://127.0.0.1:3080/#dsh-notify=session%3Asession-a',
}

class FakeNotification {
  static readonly instances: FakeNotification[] = []
  onclick: ((event: Pick<Event, 'isTrusted'>) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onshow: (() => void) | null = null
  closed = false

  constructor(
    readonly title: string,
    readonly options: { body: string; tag: string; silent: boolean },
  ) {
    FakeNotification.instances.push(this)
  }

  get silent(): boolean {
    return this.options.silent
  }

  close(): void {
    this.closed = true
    this.onclose?.()
  }

  click(): void {
    this.onclick?.({ isTrusted: true })
  }
}

function ctor(): PageNotificationCtor {
  return FakeNotification as unknown as PageNotificationCtor
}

function notifierWithFailingClose(maxActive = 2) {
  const focus = vi.fn()
  const onActivate = vi.fn()
  const notifier = createPageNotifier({
    ctor: ctor(),
    permission: () => 'granted',
    sound: () => ({ silent: true, onShown: vi.fn() }),
    focus,
    onActivate,
    maxActive,
  })
  const result = notifier.show(delivery)
  const first = FakeNotification.instances.at(-1)
  if (!result.shown || !first) throw new Error('missing notification')
  first.close = vi.fn(() => {
    throw new Error('close failed')
  })
  return { notifier, first, clickId: result.clickId, focus, onActivate }
}

describe('createPageNotifier', () => {
  it.each(['shown', 'clicked', 'closed', 'revoked', 'disposed'])(
    'ignores a late presentation error after the item was %s',
    (outcome) => {
      let granted = true
      const onShowError = vi.fn()
      const notifier = createPageNotifier({
        ctor: ctor(),
        permission: () => (granted ? 'granted' : 'denied'),
        focus: vi.fn(),
        onActivate: vi.fn(),
        onShowError,
      })
      expect(notifier.show(delivery).shown).toBe(true)
      const item = FakeNotification.instances.at(-1)
      if (!item?.onerror) throw new Error('missing error handler')
      const fail = item.onerror
      if (outcome === 'shown') item.onshow?.()
      if (outcome === 'clicked') item.click()
      if (outcome === 'closed') item.close()
      if (outcome === 'revoked') granted = false
      if (outcome === 'disposed') notifier.closeAll()
      fail()
      expect(onShowError).not.toHaveBeenCalled()
      expect(notifier.active).toBe(0)
    },
  )

  it.each([false, null, undefined, 'throws'])(
    'skips the preset when silent reads as %s',
    (value) => {
      const onShown = vi.fn()
      const notifier = createPageNotifier({
        ctor: ctor(),
        permission: () => 'granted',
        focus: vi.fn(),
        onActivate: vi.fn(),
        sound: () => ({ silent: true, onShown }),
      })
      expect(notifier.show(delivery).shown).toBe(true)
      const item = FakeNotification.instances.at(-1)
      if (!item) throw new Error('missing notification')
      expect(item.options.silent).toBe(true)
      Object.defineProperty(item, 'silent', {
        get() {
          if (value === 'throws') throw new Error('unavailable')
          return value
        },
      })
      item.onshow?.()
      expect(onShown).not.toHaveBeenCalled()
      expect(notifier.active).toBe(1)
      notifier.closeAll()
    },
  )

  it('mutes the browser chime and plays the preset once only on display', () => {
    const onShown = vi.fn()
    const notifier = createPageNotifier({
      ctor: ctor(),
      permission: () => 'granted',
      focus: vi.fn(),
      onActivate: vi.fn(),
      sound: () => ({ silent: true, onShown }),
    })
    notifier.show(delivery)
    const first = FakeNotification.instances.at(-1)
    expect(first?.options.silent).toBe(true)
    expect(onShown).not.toHaveBeenCalled()
    const show = first?.onshow
    show?.()
    show?.()
    expect(onShown).toHaveBeenCalledOnce()
    notifier.show(delivery)
    const failed = FakeNotification.instances.at(-1)
    const afterError = failed?.onshow
    failed?.onerror?.()
    afterError?.()
    notifier.show(delivery)
    const closing = FakeNotification.instances.at(-1)
    const afterClose = closing?.onshow
    notifier.closeAll()
    afterClose?.()
    expect(onShown).toHaveBeenCalledOnce()
  })

  it('selects the session once when a foreground API throws', () => {
    const { first, focus, onActivate } = notifierWithFailingClose()
    focus.mockImplementation(() => {
      throw new Error('focus denied')
    })
    expect(() => first.click()).not.toThrow()
    expect(onActivate).toHaveBeenCalledOnce()
  })

  it('shows a page notification and routes its click through focus and activation', () => {
    FakeNotification.instances.length = 0
    const focus = vi.fn()
    const onActivate = vi.fn()
    const notifier = createPageNotifier({
      ctor: ctor(),
      permission: () => 'granted',
      focus,
      onActivate,
    })

    const result = notifier.show(delivery)
    expect(result.shown).toBe(true)
    const notification = FakeNotification.instances[0]
    expect(notification?.title).toBe(delivery.title)
    expect(notification?.options).toEqual({
      body: delivery.body,
      tag: delivery.tag,
      silent: false,
    })

    notification?.click()
    expect(focus).toHaveBeenCalledTimes(1)
    expect(onActivate).toHaveBeenCalledWith(delivery, (result as { clickId: string }).clickId)
    expect(notification?.closed).toBe(true)
    expect(notifier.active).toBe(0)
  })

  it('rechecks permission if the click beats the browser revocation event', () => {
    let allowed = true
    const onActivate = vi.fn()
    const focus = vi.fn()
    const notifier = createPageNotifier({
      ctor: ctor(),
      permission: () => (allowed ? 'granted' : 'denied'),
      focus,
      onActivate,
    })
    expect(notifier.show(delivery).shown).toBe(true)
    allowed = false
    FakeNotification.instances.at(-1)?.click()
    expect(notifier.active).toBe(0)
    expect(focus).not.toHaveBeenCalled()
    expect(onActivate).not.toHaveBeenCalled()
  })

  it('reports permission states without constructing a notification', () => {
    FakeNotification.instances.length = 0
    const notifier = createPageNotifier({
      ctor: ctor(),
      permission: () => 'default',
      focus: () => undefined,
      onActivate: () => undefined,
    })
    expect(notifier.show(delivery)).toEqual({ shown: false, reason: 'permission-default' })
    expect(FakeNotification.instances).toHaveLength(0)
  })

  it('reports a constructor failure and keeps the page alive', () => {
    const Throwing = function Throwing(): void {
      throw new Error('denied by platform')
    } as unknown as PageNotificationCtor
    const notifier = createPageNotifier({
      ctor: Throwing,
      permission: () => 'granted',
      focus: () => undefined,
      onActivate: () => undefined,
    })
    expect(notifier.show(delivery)).toEqual({ shown: false, reason: 'show-failed' })
    expect(notifier.active).toBe(0)
  })

  it('treats a missing surface or a constructor failure as unusable', () => {
    expect(pageLaneUnavailable('show-failed')).toBe(true)
    expect(pageLaneUnavailable('unsupported')).toBe(true)
    expect(pageLaneUnavailable('permission-denied')).toBe(false)
    expect(pageLaneUnavailable('permission-default')).toBe(false)
  })

  it('does not play a preset if site permission is lost before the show event', () => {
    const onShown = vi.fn()
    let state: NotificationPermission = 'granted'
    const notifier = createPageNotifier({
      ctor: ctor(),
      permission: () => state,
      sound: () => ({ silent: true, onShown }),
      focus: vi.fn(),
      onActivate: vi.fn(),
    })
    expect(notifier.show(delivery).shown).toBe(true)
    state = 'denied'
    FakeNotification.instances.at(-1)?.onshow?.()
    expect(onShown).not.toHaveBeenCalled()
    notifier.closeAll()
  })

  it('activates a click once even if closing the notification throws', () => {
    const { notifier, first, clickId, focus, onActivate } = notifierWithFailingClose()
    first.click()
    first.click()
    expect(first.close).toHaveBeenCalledOnce()
    expect(focus).toHaveBeenCalledOnce()
    expect(onActivate).toHaveBeenCalledExactlyOnceWith(delivery, clickId)
    expect(notifier.active).toBe(0)
  })

  it('keeps the replacement clickable when closing the evicted notification throws', () => {
    const { notifier, first, onActivate } = notifierWithFailingClose(1)
    const next = { ...delivery, deliveryId: 'd_1111111111111111' }
    const result = notifier.show(next)
    if (!result.shown) throw new Error('replacement not shown')
    expect(notifier.active).toBe(1)
    expect(first.close).toHaveBeenCalledOnce()
    first.click()
    FakeNotification.instances.at(-1)?.click()
    expect(onActivate).toHaveBeenCalledExactlyOnceWith(next, result.clickId)
    expect(notifier.active).toBe(0)
  })

  it('detaches failed notifications and closes the rest when closeAll encounters an error', () => {
    const { notifier, first } = notifierWithFailingClose()
    notifier.show(delivery)
    const second = FakeNotification.instances.at(-1)
    notifier.closeAll()
    expect(first).toMatchObject({ onshow: null, onclick: null, onclose: null, onerror: null })
    expect(second?.closed).toBe(true)
    expect(notifier.active).toBe(0)
    notifier.closeAll()
    expect(first.close).toHaveBeenCalledOnce()
    expect(notifier.show(delivery).shown).toBe(true)
    notifier.closeAll()
  })

  it('evicts the oldest notification at the active bound and closes all on demand', () => {
    FakeNotification.instances.length = 0
    const notifier = createPageNotifier({
      ctor: ctor(),
      permission: () => 'granted',
      focus: () => undefined,
      onActivate: () => undefined,
      maxActive: 1,
    })
    notifier.show(delivery)
    notifier.show({ ...delivery, deliveryId: 'd_1111111111111111' })
    expect(FakeNotification.instances[0]?.closed).toBe(true)
    expect(notifier.active).toBe(1)
    notifier.closeAll()
    expect(notifier.active).toBe(0)
  })
})
