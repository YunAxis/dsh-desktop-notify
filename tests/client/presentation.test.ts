// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { presentDelivery } from '../../src/client/index.ts'
import type { PageNotifier } from '../../src/client/page-notify.ts'
import type { Delivery } from '../../src/shared/contract.ts'
import type { ClickId } from '../../src/shared/ids.ts'

const delivery: Delivery = {
  deliveryId: 'd_0123456789abcdef',
  target: { kind: 'session', sessionId: 'session-a' },
  title: '回复已完成',
  body: '当前会话的本轮回复已完成。',
  tag: 'ddn:d_0123456789abcdef',
  createdAtMs: 1_767_225_600_000,
  deepLink: 'http://127.0.0.1:3080/#dsh-notify=session%3Asession-a',
}

function failedPageNotifier(): PageNotifier {
  return {
    show: () => ({ shown: false, reason: 'show-failed' }),
    closeAll: () => undefined,
    active: 0,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('presentDelivery', () => {
  it('uses the service worker fallback when the page notification fails on web', async () => {
    const showNotification = vi.fn(async () => undefined)
    vi.stubGlobal('Notification', { permission: 'granted' })
    vi.stubGlobal('navigator', {
      serviceWorker: { ready: Promise.resolve({ showNotification }) },
    })
    const onUnavailable = vi.fn()
    await presentDelivery('web', delivery, failedPageNotifier(), onUnavailable)
    expect(showNotification).toHaveBeenCalledTimes(1)
    expect(onUnavailable).not.toHaveBeenCalled()
  })

  it('reports the lane unavailable when the web worker is also missing', async () => {
    vi.stubGlobal('Notification', { permission: 'granted' })
    vi.stubGlobal('navigator', {
      serviceWorker: { ready: Promise.reject(new Error('no worker')) },
    })
    const onUnavailable = vi.fn()
    await presentDelivery('web', delivery, failedPageNotifier(), onUnavailable)
    expect(onUnavailable).toHaveBeenCalledWith('show-failed')
  })

  it('does not try the web worker on desktop', async () => {
    const showNotification = vi.fn(async () => undefined)
    vi.stubGlobal('Notification', { permission: 'granted' })
    vi.stubGlobal('navigator', {
      serviceWorker: { ready: Promise.resolve({ showNotification }) },
    })
    const onUnavailable = vi.fn()
    await presentDelivery('desktop', delivery, failedPageNotifier(), onUnavailable)
    expect(showNotification).not.toHaveBeenCalled()
    expect(onUnavailable).toHaveBeenCalledWith('show-failed')
  })

  it('does nothing further when the page notification was shown', async () => {
    const notify = vi.fn()
    vi.stubGlobal('navigator', {
      serviceWorker: { ready: Promise.resolve({ showNotification: notify }) },
    })
    const onUnavailable = vi.fn()
    const page: PageNotifier = {
      show: () => ({ shown: true, clickId: 'c_0123456789abcdef' as ClickId }),
      closeAll: () => undefined,
      active: 1,
    }
    await presentDelivery('web', delivery, page, onUnavailable)
    expect(notify).not.toHaveBeenCalled()
    expect(onUnavailable).not.toHaveBeenCalled()
  })
})
