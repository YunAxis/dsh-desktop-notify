// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientContext } from '../../src/client/dsh-ctx.ts'
import { apply } from '../../src/client/index.ts'
import type { PageReport } from '../../src/shared/contract.ts'

const BROWSER_KEY = 'dsh-desktop-notify:browser-notifications:v1'

afterEach(() => vi.unstubAllGlobals())

function page(
  protocol: 'dsh-app:' | 'https:',
  command: boolean | 'deliver' | 'online' = false,
  nativeOnly = false,
  reportGate?: Promise<void>,
) {
  const openSession = vi.fn()
  const endpoints: string[] = []
  let hostBrowserDisabled = nativeOnly
  const prefs = new Map([[BROWSER_KEY, String(nativeOnly)]])
  const storage = {
    getItem: (key: string) => prefs.get(key) ?? null,
    setItem: (key: string, value: string) => prefs.set(key, value),
  }
  const window = Object.assign(new EventTarget(), {
    localStorage: storage,
    crypto: globalThis.crypto,
    isSecureContext: true,
  })
  const document = Object.assign(new EventTarget(), {
    body: null,
    visibilityState: 'visible',
    hasFocus: () => true,
  })
  const reports: PageReport[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    endpoints.push(String(input))
    if (command && String(input).startsWith('/dnotify/events?')) {
      const id = new URL(String(input), 'https://example.org').searchParams.get('pageId')
      const hello = { pageId: id, deliverySeq: 0, serverTimeMs: 1 }
      if (command === 'online') {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(`event: hello\ndata: ${JSON.stringify(hello)}\n\n`),
            )
          },
        })
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
      }
      const navigate = {
        clickId: 'c_0123456789abcdef',
        target: { kind: 'session', sessionId: 'precise-session' },
        deepLink: '',
        atMs: 2,
      }
      const delivery = {
        deliveryId: 'd_0123456789abcdef',
        tag: 'ddn:d_0123456789abcdef',
        title: 'Example',
        body: '',
        createdAtMs: 2,
        target: navigate.target,
        deepLink: '',
      }
      const message =
        command === 'deliver'
          ? `event: deliver\ndata: ${JSON.stringify(delivery)}`
          : `event: navigate\ndata: ${JSON.stringify(navigate)}`
      return new Response(`event: hello\ndata: ${JSON.stringify(hello)}\n\n${message}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    if (String(input) === '/dnotify/pages/report') {
      reports.push(JSON.parse(String(init?.body)) as PageReport)
      if (reportGate) await reportGate
      return Response.json({
        accepted: true,
        ...(hostBrowserDisabled ? { hostBrowserDisabled } : {}),
      })
    }
    return new Response(null, { status: 401 })
  }
  const permission = Promise.withResolvers<NotificationPermission>()
  const show = vi.fn<(options: NotificationOptions, onShow: () => void) => void>()
  class PageNotification {
    static permission: NotificationPermission = 'default'
    static requestPermission = vi.fn(() => permission.promise)
    close = vi.fn()
    readonly silent: boolean | null | undefined
    onshow: (() => void) | null = null
    constructor(_title: string, options: NotificationOptions) {
      this.silent = options.silent
      show(options, () => this.onshow?.())
    }
  }
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', document)
  vi.stubGlobal('location', { protocol, pathname: '/', hash: '' })
  vi.stubGlobal('navigator', {})
  vi.stubGlobal('fetch', fetchImpl)
  vi.stubGlobal('Notification', PageNotification)
  const cleanups: (() => void)[] = []
  const ctx: ClientContext = {
    effect(run) {
      const cleanup = run()
      if (typeof cleanup === 'function') cleanups.push(() => cleanup())
      return () => undefined
    },
    get: (name) => (name === 'uiWorkspace' ? { openSession } : undefined),
    on: () => () => undefined,
  }
  apply(ctx)
  return {
    openSession,
    endpoints,
    notifications: PageNotification,
    show,
    reports,
    setSound(value: string) {
      const key = 'dsh-desktop-notify:sound:v1'
      prefs.set(key, value)
      window.dispatchEvent(Object.assign(new Event('storage'), { key, storageArea: storage }))
    },
    enableHostBrowser() {
      hostBrowserDisabled = false
      window.dispatchEvent(new Event('focus'))
    },
    setBrowser(value: boolean) {
      prefs.set(BROWSER_KEY, String(value))
      window.dispatchEvent(
        Object.assign(new Event('storage'), { key: BROWSER_KEY, storageArea: storage }),
      )
    },
    grant() {
      PageNotification.permission = 'granted'
      permission.resolve('granted')
    },
    dispose() {
      for (const cleanup of cleanups) cleanup()
    },
  }
}

describe('the page client notification permission', () => {
  it.each([
    ['silent', true],
    ['system', false],
    ['knock', true],
  ] as const)(
    'applies the latest %s choice to an incoming browser delivery',
    async (sound, silent) => {
      const audio = vi.fn(function blockedAudio() {
        throw new Error('blocked')
      })
      vi.stubGlobal('AudioContext', audio)
      const test = page('https:', 'deliver')
      try {
        test.grant()
        test.setBrowser(true)
        test.setSound(sound)
        await vi.waitFor(() => expect(test.show).toHaveBeenCalledOnce())
        expect(test.show.mock.calls[0]?.[0]).toMatchObject({ silent })
        expect(audio).not.toHaveBeenCalled()
        const displayed = test.show.mock.calls[0]?.[1]
        if (!displayed) throw new Error('missing notification')
        displayed()
        displayed()
        expect(audio).toHaveBeenCalledTimes(sound === 'knock' ? 1 : 0)
      } finally {
        test.dispose()
      }
    },
  )

  it('does not send audio choices to the host or refresh presence for sound alone', async () => {
    const test = page('https:')
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      const count = test.reports.length
      test.setSound('drop')
      test.setSound('silent')
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(test.reports).toHaveLength(count)
      test.setBrowser(true)
      expect(test.reports.at(-1)).not.toHaveProperty('sound')
      expect(test.notifications.requestPermission).not.toHaveBeenCalled()
    } finally {
      test.dispose()
    }
  })

  it.each(['dsh-app:', 'https:'] as const)(
    'handles a native navigation only in the desktop renderer (%s)',
    async (protocol) => {
      const test = page(protocol, true)
      try {
        await vi.waitFor(() => expect(test.reports.length).toBeGreaterThan(0))
        if (protocol === 'dsh-app:')
          await vi.waitFor(() =>
            expect(test.openSession).toHaveBeenCalledExactlyOnceWith('precise-session'),
          )
        else expect(test.openSession).not.toHaveBeenCalled()
        expect(test.endpoints).not.toContain('/dnotify/raise')
        expect(test.notifications.requestPermission).not.toHaveBeenCalled()
      } finally {
        test.dispose()
      }
    },
  )

  it('skips Electron permission on a native-only host until a current report allows it', async () => {
    const test = page('dsh-app:', 'online', true)
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(test.reports.length).toBeGreaterThan(0)
      expect(test.notifications.requestPermission).not.toHaveBeenCalled()
      test.setBrowser(false)
      test.setBrowser(true)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(test.notifications.requestPermission).not.toHaveBeenCalled()
      test.enableHostBrowser()
      await vi.waitFor(() => expect(test.notifications.requestPermission).toHaveBeenCalledOnce())
    } finally {
      test.dispose()
    }
  })

  it('does not warm up Electron from a delayed report after the initial stream was refused', async () => {
    const ack = Promise.withResolvers<void>()
    const test = page('dsh-app:', false, false, ack.promise)
    try {
      test.setBrowser(true)
      await new Promise<void>((resolve) => setImmediate(resolve))
      ack.resolve()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(test.notifications.requestPermission).not.toHaveBeenCalled()
    } finally {
      test.dispose()
    }
  })

  it('does not warm up Electron from a report acknowledged after its stream closed', async () => {
    const ack = Promise.withResolvers<void>()
    const test = page('dsh-app:', true, false, ack.promise)
    try {
      test.setBrowser(true)
      // This stream ends immediately after hello and the navigation command.
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(test.openSession).toHaveBeenCalledOnce()
      expect(test.reports.at(-1)?.browserEnabled).toBeUndefined()
      ack.resolve()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(test.notifications.requestPermission).not.toHaveBeenCalled()
    } finally {
      test.dispose()
    }
  })

  it('warms up Electron on first opt-in after starting opted out', async () => {
    const test = page('dsh-app:', 'online')
    try {
      expect(test.notifications.requestPermission).not.toHaveBeenCalled()
      test.setBrowser(true)
      test.setBrowser(false)
      test.setBrowser(true)
      await vi.waitFor(() => expect(test.notifications.requestPermission).toHaveBeenCalledOnce())
      test.grant()
      await vi.waitFor(() => expect(test.reports.at(-1)).toMatchObject({ permission: 'granted' }))
      expect(test.reports.at(-1)?.browserEnabled).toBeUndefined()
    } finally {
      test.dispose()
    }
  })

  it('does not request Web permission when a browser preference changes', () => {
    const test = page('https:')
    try {
      test.setBrowser(true)
      expect(test.notifications.requestPermission).not.toHaveBeenCalled()
    } finally {
      test.dispose()
    }
  })
})
