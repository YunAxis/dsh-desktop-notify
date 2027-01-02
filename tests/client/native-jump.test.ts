// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNativeJumpClient, jumpBrowser } from '../../src/client/native-jump.ts'
import type { NavigationQueue } from '../../src/client/navigation-queue.ts'
import { NATIVE_JUMP_WINDOW_MS } from '../../src/shared/contract.ts'

function setup() {
  vi.useFakeTimers()
  const signal = new AbortController()
  const doc = Object.assign(new EventTarget(), {
    title: 'DSH',
    head: {},
    visibilityState: 'hidden',
    hasFocus: (): boolean => true,
  })
  const win = new EventTarget()
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', win)
  let update = () => {}
  vi.stubGlobal(
    'MutationObserver',
    class {
      constructor(callback: () => void) {
        update = callback
      }
      observe() {}
      disconnect() {
        update = () => {}
      }
    },
  )
  const dispatch = vi.fn<NavigationQueue['dispatch']>()
  const jump = createNativeJumpClient('chrome', () => true, dispatch)
  const mark = { step: 'mark', marker: 'b'.repeat(32), atMs: Date.now() } as const
  const open = { ...mark, step: 'open', target: { kind: 'session', sessionId: 'a' } } as const
  jump.receive(mark, signal.signal)
  const receive = (step: 'open' | 'cancel') => jump.receive({ ...open, step }, signal.signal)
  return { doc, win, signal, jump, open, mark, receive, dispatch, mutate: () => update() }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('native toast tab selection', () => {
  it('advertises only a supported top-level local Windows browser', () => {
    const top = {}
    vi.stubGlobal('window', Object.assign(top, { top }))
    vi.stubGlobal('navigator', { userAgent: 'Windows Chrome/158.0' })
    vi.stubGlobal('location', { protocol: 'http:', hostname: 'localhost' })
    expect(jumpBrowser()).toBe('chrome')
    navigatorMock('Windows Firefox/156.0')
    expect(jumpBrowser()).toBe('firefox')
    vi.stubGlobal('location', { protocol: 'https:', hostname: 'other.example' })
    expect(jumpBrowser()).toBeUndefined()
    vi.stubGlobal('location', { protocol: 'dsh-app:', hostname: '127.0.0.1' })
    expect(jumpBrowser()).toBeUndefined()
    vi.stubGlobal('location', { protocol: 'https:', hostname: '127.0.0.1' })
    expect(jumpBrowser()).toBe('firefox')
    for (const ua of [
      'Macintosh Firefox/156.0',
      'Android Chrome/158.0',
      'Windows Chrome/158.0 Edg/158.0',
      'Windows Chrome/158.0 Electron/41.0',
      'Windows Firefox/156.0 Electron/41.0',
    ]) {
      navigatorMock(ua)
      expect(jumpBrowser()).toBeUndefined()
    }
    function navigatorMock(userAgent: string) {
      vi.stubGlobal('navigator', { userAgent })
    }
  })

  it('preserves title updates and requires the matching marker, timestamp, stream and foreground', () => {
    const { doc, dispatch, signal, jump, mark, open, mutate, receive } = setup()
    expect(doc.title).toBe(`[DDN-${mark.marker}] DSH`)
    doc.title = 'New title'
    mutate()
    expect(doc.title).toContain(mark.marker)
    doc.visibilityState = 'visible'
    jump.receive({ ...open, marker: 'c'.repeat(32) }, signal.signal)
    jump.receive({ ...open, atMs: mark.atMs + 1 }, signal.signal)
    jump.receive(open, new AbortController().signal)
    expect(dispatch).not.toHaveBeenCalled()
    receive('open')
    receive('open')
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      open.target,
      expect.any(Function),
      expect.any(Function),
    )
    expect(doc.title).toBe('New title')
    const allowed = dispatch.mock.calls[0]?.[2]
    expect(allowed?.()).toBe(true)
    doc.dispatchEvent(new Event('pointerdown'))
    expect(allowed?.()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not duplicate or leak the locator when the workspace decorates its title', () => {
    const { doc, mark, mutate, jump } = setup()
    doc.title = `(2) ${doc.title}`
    mutate()
    expect(doc.title).toBe(`[DDN-${mark.marker}] (2) DSH`)
    doc.title = `Other · ${doc.title}`
    jump.clear()
    expect(doc.title).toBe('Other · (2) DSH')
  })

  it('can mark and restore an empty tab title', () => {
    const { doc, mark, mutate, jump } = setup()
    doc.title = ''
    mutate()
    expect(doc.title).toBe(`[DDN-${mark.marker}]`)
    jump.clear()
    expect(doc.title).toBe('')
  })

  it.each([
    'hidden',
    'unfocused',
    'cancel',
    'timeout',
    'blur',
    'keyboard',
    'reconnect',
    'rewrites',
    'dispose',
  ])('fails closed after %s', (reason) => {
    const { doc, win, jump, dispatch, signal, mutate, receive } = setup()
    switch (reason) {
      case 'hidden':
        receive('open')
        break
      case 'unfocused':
        doc.visibilityState = 'visible'
        doc.hasFocus = () => false
        receive('open')
        break
      case 'cancel':
        receive('cancel')
        break
      case 'timeout':
        vi.advanceTimersByTime(NATIVE_JUMP_WINDOW_MS)
        break
      case 'blur':
        win.dispatchEvent(new Event('blur'))
        break
      case 'keyboard':
        doc.dispatchEvent(new Event('keydown'))
        break
      case 'reconnect':
        signal.abort()
        break
      case 'rewrites':
        for (let i = 0; i < 10; i++) {
          doc.title = 'DSH'
          mutate()
        }
        break
      case 'dispose':
        jump.clear()
        break
    }
    doc.visibilityState = 'visible'
    doc.hasFocus = () => true
    receive('open')
    expect(dispatch).not.toHaveBeenCalled()
    expect(doc.title).toBe('DSH')
    expect(vi.getTimerCount()).toBe(0)
  })
})
