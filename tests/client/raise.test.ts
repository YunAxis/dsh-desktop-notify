// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { raiseDesktopWindow } from '../../src/client/raise.ts'

afterEach(() => {
  vi.useRealTimers()
})

describe('raiseDesktopWindow', () => {
  it('posts to the raise route when a desktop window is not focused', async () => {
    const send = vi.fn(async () => new Response(null, { status: 204 }))
    raiseDesktopWindow({ runtime: 'desktop', hasFocus: () => false, send })
    expect(send).toHaveBeenCalledTimes(1)
    const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/dnotify/raise')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['x-ddn-client']).toBe('1')
    expect(init.credentials).toBe('same-origin')
    expect(init).toMatchObject({
      mode: 'same-origin',
      redirect: 'error',
      referrerPolicy: 'origin',
    })
    await Promise.resolve()
  })

  it('does not raise a desktop window that already has focus', () => {
    const send = vi.fn(async () => new Response(null, { status: 204 }))
    raiseDesktopWindow({ runtime: 'desktop', hasFocus: () => true, send })
    expect(send).not.toHaveBeenCalled()
  })

  it('does not raise anything on the web runtime', () => {
    const send = vi.fn(async () => new Response(null, { status: 204 }))
    raiseDesktopWindow({ runtime: 'web', hasFocus: () => false, send })
    expect(send).not.toHaveBeenCalled()
  })

  it('coalesces concurrent raise requests', async () => {
    let release: ((value: unknown) => void) | undefined
    const send = vi.fn(
      () =>
        new Promise((resolve) => {
          release = resolve
        }),
    )
    raiseDesktopWindow({ runtime: 'desktop', hasFocus: () => false, send })
    raiseDesktopWindow({ runtime: 'desktop', hasFocus: () => false, send })
    expect(send).toHaveBeenCalledTimes(1)
    release?.(new Response(null, { status: 204 }))
    await Promise.resolve()
    await Promise.resolve()
    raiseDesktopWindow({ runtime: 'desktop', hasFocus: () => false, send })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('swallows a failed request and a synchronous transport error', async () => {
    const rejected = vi.fn(async () => Promise.reject(new Error('offline')))
    expect(() =>
      raiseDesktopWindow({ runtime: 'desktop', hasFocus: () => false, send: rejected }),
    ).not.toThrow()
    await Promise.resolve()

    const throwing = vi.fn(() => {
      throw new Error('no fetch')
    })
    expect(() =>
      raiseDesktopWindow({ runtime: 'desktop', hasFocus: () => false, send: throwing }),
    ).not.toThrow()
  })
})
