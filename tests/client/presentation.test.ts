// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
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
  deepLink: 'https://dsh.example.test/#dsh-notify=session%3Asession-a',
}

function failedPageNotifier(): PageNotifier {
  return {
    show: () => ({ shown: false, reason: 'show-failed' }),
    closeAll: () => undefined,
    active: 0,
  }
}

describe('presentDelivery', () => {
  it('uses the service worker fallback when the page notification fails on web', async () => {
    const worker = { show: vi.fn(async () => ({ shown: true as const })) }
    const onUnavailable = vi.fn()
    await presentDelivery('web', delivery, failedPageNotifier(), onUnavailable, worker)
    expect(worker.show).toHaveBeenCalledOnce()
    expect(onUnavailable).not.toHaveBeenCalled()
  })

  it('honors a browser opt-out even when a delivery was already queued', async () => {
    const worker = { show: vi.fn(async () => ({ shown: true as const })) }
    const page = { ...failedPageNotifier(), show: vi.fn(failedPageNotifier().show) }
    const onUnavailable = vi.fn()
    await presentDelivery('web', delivery, page, onUnavailable, worker, () => false)
    expect(page.show).not.toHaveBeenCalled()
    expect(worker.show).not.toHaveBeenCalled()
    expect(onUnavailable).not.toHaveBeenCalled()
  })

  it('uses a live worker permission failure instead of starting a page-lane cooldown', async () => {
    const reply = Promise.withResolvers<{ shown: false; reason: 'permission-denied' }>()
    const worker = { show: vi.fn(() => reply.promise) }
    const onUnavailable = vi.fn()
    const pending = presentDelivery('web', delivery, failedPageNotifier(), onUnavailable, worker)
    reply.resolve({ shown: false, reason: 'permission-denied' })
    await pending
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith('permission-denied')
  })

  it('reports the lane unavailable when the web worker is also missing', async () => {
    const onUnavailable = vi.fn()
    await presentDelivery('web', delivery, failedPageNotifier(), onUnavailable)
    expect(onUnavailable).toHaveBeenCalledWith('show-failed')
  })

  it('does not try the web worker on desktop', async () => {
    const worker = { show: vi.fn(async () => ({ shown: true as const })) }
    const onUnavailable = vi.fn()
    await presentDelivery('desktop', delivery, failedPageNotifier(), onUnavailable, worker)
    expect(worker.show).not.toHaveBeenCalled()
    expect(onUnavailable).toHaveBeenCalledWith('show-failed')
  })

  it('does nothing further when the page notification was shown', async () => {
    const worker = { show: vi.fn(async () => ({ shown: true as const })) }
    const onUnavailable = vi.fn()
    const page: PageNotifier = {
      show: () => ({ shown: true, clickId: 'c_0123456789abcdef' as ClickId }),
      closeAll: () => undefined,
      active: 1,
    }
    await presentDelivery('web', delivery, page, onUnavailable, worker)
    expect(worker.show).not.toHaveBeenCalled()
    expect(onUnavailable).not.toHaveBeenCalled()
  })
})
