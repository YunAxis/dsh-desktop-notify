// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClickFocus } from '../../src/client/raise.ts'
import type { Runtime } from '../../src/shared/contract.ts'

const session = { kind: 'session', sessionId: 's' } as const

function mounted(runtime: Runtime = 'desktop') {
  vi.useFakeTimers()
  const page = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    hasFocus: vi.fn(() => false),
  })
  const frame = Object.assign(new EventTarget(), { focus: vi.fn(), setTimeout, clearTimeout })
  vi.stubGlobal('document', page)
  vi.stubGlobal('window', frame)
  const send = vi.fn(
    async (_url: string, _init: RequestInit) => new Response(null, { status: 204 }),
  )
  const focus = createClickFocus(runtime, send)
  return { page, frame, send, focus }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('notification click focus', () => {
  it('uses the gesture before requesting a single same-origin restore', () => {
    const { frame, send, focus } = mounted()
    focus.page(session)
    focus.page(session)
    expect(frame.focus).toHaveBeenCalledBefore(send)
    expect(send).toHaveBeenCalledExactlyOnceWith(
      '/dnotify/raise',
      expect.objectContaining({
        method: 'POST',
        headers: { 'x-ddn-client': '1' },
        credentials: 'same-origin',
        mode: 'same-origin',
        redirect: 'error',
        referrerPolicy: 'origin',
      }),
    )
    focus.dispose()
  })

  it('stops at a focused visible document but checks hidden ones even with stale focus', () => {
    const { page, frame, send, focus } = mounted()
    frame.focus.mockImplementation(() => page.hasFocus.mockReturnValue(true))
    focus.page(session)
    expect(send).not.toHaveBeenCalled()
    page.visibilityState = 'hidden'
    focus.page(session)
    expect(send).toHaveBeenCalledOnce()
    focus.dispose()
  })

  it('checks Windows Desktop at the OS even with stale foreground reported by Electron', () => {
    const { page, send, focus } = mounted()
    vi.stubGlobal('navigator', { userAgent: 'Windows NT 10.0 Electron' })
    page.hasFocus.mockReturnValue(true)
    focus.page(session)
    expect(send).toHaveBeenCalledOnce()
    focus.dispose()
  })

  it('retries in a newly shown desktop renderer once, without another host request', async () => {
    const { page, frame, send, focus } = mounted()
    page.visibilityState = 'hidden'
    send.mockResolvedValue(new Response(null, { status: 202 }))
    focus.page(session)
    page.visibilityState = 'visible'
    page.dispatchEvent(new Event('visibilitychange'))
    page.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(100)
    expect(frame.focus).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    focus.dispose()
  })

  it('gives a visible renderer a final chance after a host could not verify foreground', async () => {
    const { frame, send, focus } = mounted()
    send.mockResolvedValue(new Response(null, { status: 202 }))
    focus.page(session)
    await vi.advanceTimersByTimeAsync(0)
    expect(frame.focus).toHaveBeenCalledTimes(2)
    focus.dispose()
  })

  it.each(['focus', 'blur', 'pagehide'])('does not reclaim focus after %s', async (name) => {
    const { frame, send, focus } = mounted('web')
    focus.page(session)
    frame.dispatchEvent(new Event(name))
    await vi.advanceTimersByTimeAsync(150)
    expect(frame.focus).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
    focus.dispose()
  })

  it('allows one web retry during restore, then respects an external target', async () => {
    const { frame, send, focus } = mounted('web')
    focus.page(session)
    await vi.advanceTimersByTimeAsync(500)
    expect(frame.focus).toHaveBeenCalledTimes(2)
    focus.page(session)
    focus.page({ kind: 'url', url: 'https://example.org/' })
    focus.page({ kind: 'none' })
    await vi.advanceTimersByTimeAsync(500)
    expect(frame.focus).toHaveBeenCalledTimes(3)
    expect(send).not.toHaveBeenCalled()
    focus.dispose()
  })

  it('uses only the renderer for handoffs and tolerates throwing focus APIs', () => {
    const { page, frame, send, focus } = mounted()
    page.hasFocus.mockImplementation(() => {
      throw new Error('denied')
    })
    frame.focus.mockImplementation(() => {
      throw new Error('denied')
    })
    expect(() => focus.handoff(session)).not.toThrow()
    expect(frame.focus).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
    send.mockImplementationOnce(() => {
      throw new Error('network')
    })
    expect(() => focus.page(session)).not.toThrow()
    expect(send).toHaveBeenCalledOnce()
    focus.dispose()
  })

  it('bounds a hung transport and releases the next click, even if fetch ignores abort', async () => {
    const { send, focus } = mounted()
    send.mockReturnValue(new Promise(() => {}))
    focus.page(session)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(send.mock.calls[0]?.[1].signal?.aborted).toBe(true)
    focus.page(session)
    expect(send).toHaveBeenCalledTimes(2)
    focus.dispose()
    expect(send.mock.calls[1]?.[1].signal?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('discards a stale reply after disposal and leaves the next mount independent', async () => {
    const { frame, page, send, focus } = mounted()
    const pending = Promise.withResolvers<Response>()
    send.mockReturnValue(pending.promise)
    focus.page(session)
    focus.dispose()
    pending.resolve(new Response(null, { status: 202 }))
    page.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(frame.focus).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]?.[1].signal?.aborted).toBe(true)
    const next = createClickFocus('desktop', send)
    next.page(session)
    expect(send).toHaveBeenCalledTimes(2)
    next.dispose()
  })
})
