// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientContext, SessionListStateLike, SessionsLike } from '../../src/client/dsh-ctx.ts'
import { apply } from '../../src/client/index.ts'
import type { PageReport } from '../../src/shared/contract.ts'

const BROWSER_KEY = 'dsh-desktop-notify:browser-notifications:v1'

afterEach(() => vi.unstubAllGlobals())

function page(
  protocol: 'dsh-app:' | 'https:' | 'http:',
  command: boolean | 'deliver' | 'online' | 'bound' | 'link' = false,
  nativeOnly = false,
  reportGate?: Promise<void>,
  navigator: object = {},
  sessions?: SessionsLike,
) {
  const openSession = vi.fn()
  let workspaceReady = true
  const services = new Set<(name: string) => void>()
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
    focus: vi.fn(),
    setTimeout,
    clearTimeout,
  })
  const document = Object.assign(new EventTarget(), {
    body: null,
    visibilityState: 'visible',
    hasFocus: (): boolean => true,
  })
  const reports: PageReport[] = []
  const reportResponses: Promise<Response>[] = []
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  const fetchImpl: typeof fetch = async (input, init) => {
    endpoints.push(String(input))
    if (command && String(input).startsWith('/dnotify/events?')) {
      const params = new URL(String(input), 'https://example.org').searchParams
      const hello = {
        pageId: params.get('pageId'),
        deliverySeq: 0,
        serverTimeMs: 1,
        ...(command === 'bound' ? { streamSeq: Number(params.get('seq')) } : {}),
      }
      if (command === 'online' || command === 'bound' || command === 'link') {
        const body = new ReadableStream({
          start(controller) {
            stream = controller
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
      const response = reportResponses.shift()
      if (response) return response
      if (reportGate) await reportGate
      return Response.json({
        accepted: true,
        diagnostics:
          protocol === 'https:'
            ? { access: 'remote', native: 'blocked' }
            : { access: 'local', native: 'ready' },
        ...(hostBrowserDisabled ? { hostBrowserDisabled } : {}),
      })
    }
    return new Response(null, { status: 401 })
  }
  const permission = Promise.withResolvers<NotificationPermission>()
  const show = vi.fn<(options: NotificationOptions, onShow: () => void) => void>()
  class PageNotification {
    static latest: PageNotification | undefined
    static permission: NotificationPermission = 'default'
    static requestPermission = vi.fn(() => permission.promise)
    close = vi.fn()
    readonly silent: boolean | null | undefined
    onshow: (() => void) | null = null
    onclick: ((event: Pick<Event, 'isTrusted'>) => void) | null = null
    onerror: (() => void) | null = null
    constructor(_title: string, options: NotificationOptions) {
      PageNotification.latest = this
      this.silent = options.silent
      show(options, () => this.onshow?.())
    }
  }
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', document)
  const origin =
    protocol === 'dsh-app:'
      ? 'dsh-app://app'
      : protocol === 'http:'
        ? 'http://localhost'
        : 'https://example.org'
  const hash = command === 'link' ? '#tab=main&dsh-notify=session%3Alinked' : ''
  vi.stubGlobal('location', { protocol, origin, pathname: '/', search: '?view=one', hash })
  vi.stubGlobal('navigator', navigator)
  vi.stubGlobal('fetch', fetchImpl)
  vi.stubGlobal('Notification', PageNotification)
  const cleanups: (() => void)[] = []
  const ctx: ClientContext = {
    effect(run) {
      const cleanup = run()
      if (typeof cleanup === 'function') cleanups.push(() => cleanup())
      return () => undefined
    },
    get(name) {
      if (name === 'sessions') return sessions
      return workspaceReady && name === 'uiWorkspace' ? { openSession } : undefined
    },
    on: (_, listener) => {
      services.add(listener)
      return () => services.delete(listener)
    },
  }
  apply(ctx)
  return {
    document,
    window,
    openSession,
    setSessions(next: SessionsLike | undefined) {
      sessions = next
      for (const listener of services) listener('sessions')
    },
    workspace(ready: boolean) {
      workspaceReady = ready
      for (const listener of services) listener('uiWorkspace')
    },
    endpoints,
    notifications: PageNotification,
    show,
    reports,
    reportResponses,
    bye(reason: 'replaced' | 'shutdown') {
      if (!stream) throw new Error('missing live stream')
      stream.enqueue(
        new TextEncoder().encode(`event: bye\ndata: ${JSON.stringify({ reason })}\n\n`),
      )
      stream.close()
    },
    deliverSound() {
      if (!stream) throw new Error('missing stream')
      const delivery = {
        deliveryId: 'd_0123456789abcdef',
        tag: 'ddn:d_0123456789abcdef',
        title: 'Example',
        body: '',
        createdAtMs: 2,
        target: { kind: 'session', sessionId: 'precise-session' },
        deepLink: '',
      }
      stream.enqueue(
        new TextEncoder().encode(`event: deliver\ndata: ${JSON.stringify(delivery)}\n\n`),
      )
    },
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

function webWorker(origin = 'https://example.org') {
  const active = Object.assign(new EventTarget(), {
    scriptURL: `${origin}/dnotify/sw.js`,
    state: 'activated',
  })
  const showNotification = vi.fn(async () => undefined)
  const registration = Object.assign(new EventTarget(), {
    active,
    waiting: null,
    installing: null,
    scope: `${origin}/dnotify/`,
    showNotification,
  })
  const serviceWorker = Object.assign(new EventTarget(), {
    getRegistration: async () => registration,
    register: vi.fn(async () => registration),
  })
  return { active, serviceWorker, showNotification }
}

describe('browser delivery across devices', () => {
  it('tracks late and replaced session services and detaches retired listeners', () => {
    function service(id: string) {
      const listeners = new Set<() => void>()
      const snapshot = { ids: [id], byId: { [id]: { retainedBy: { mainView: 1 } } } }
      return {
        list: {
          subscribe(listener: () => void) {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          getSnapshot: () => snapshot,
        },
        retainInfo: vi.fn(),
        listeners,
      }
    }
    const t = page('https:', 'bound')
    const a = service('a')
    const b = service('b')
    try {
      expect(t.reports.at(-1)?.sessionId).toBeNull()
      t.setSessions(a)
      expect(t.reports.at(-1)?.sessionId).toBe('a')
      t.setSessions(b)
      expect(a.listeners.size).toBe(0)
      expect(b.listeners.size).toBe(1)
      expect(t.reports.at(-1)?.sessionId).toBe('b')
      const sent = t.reports.length
      t.setSessions(b)
      expect(t.reports.length).toBe(sent)
      t.setSessions(undefined)
      expect(b.listeners.size).toBe(0)
      expect(t.reports.at(-1)?.sessionId).toBeNull()
      t.setSessions(a)
    } finally {
      t.dispose()
    }
    expect(a.listeners.size).toBe(0)
  })

  it.each(['shutdown', 'replaced'] as const)(
    'ignores late grants and worker clicks after %s',
    async (reason) => {
      const { active, serviceWorker } = webWorker()
      const subscribe = vi.spyOn(serviceWorker, 'addEventListener')
      const t = page('https:', 'bound', false, undefined, { serviceWorker })
      try {
        t.grant()
        t.setBrowser(true)
        await vi.waitFor(() => expect(t.reports.at(-1)?.streamSeq).toBe(1))
        const handler = subscribe.mock.calls.find(([type]) => type === 'message')?.[1]
        if (typeof handler !== 'function') throw new Error('missing handoff listener')
        const click = (clickId: string) =>
          handler({
            source: active,
            isTrusted: true,
            origin: 'https://example.org',
            data: {
              type: 'ddn:navigate',
              clickId,
              deliveryId: 'd_0123456789abcdef',
              target: 'session:example',
            },
          } as unknown as MessageEvent)
        const slow = Promise.withResolvers<Response>()
        t.reportResponses.push(slow.promise)
        t.window.dispatchEvent(new Event('focus'))
        t.bye(reason)
        await new Promise<void>((resolve) => setImmediate(resolve))
        slow.resolve(Response.json({ accepted: true }))
        await new Promise<void>((resolve) => setImmediate(resolve))
        click('c_0123456789abcdef')
        expect(t.openSession).not.toHaveBeenCalled()
        t.window.dispatchEvent(new Event('online'))
        await new Promise<void>((resolve) => setImmediate(resolve))
        click('c_0123456789abcde0')
        if (reason === 'shutdown') {
          expect(t.reports.at(-1)?.streamSeq).toBe(2)
          expect(t.openSession).toHaveBeenCalledExactlyOnceWith('example')
        } else {
          expect(t.reports.at(-1)?.streamSeq).toBe(1)
          expect(t.openSession).not.toHaveBeenCalled()
        }
      } finally {
        t.dispose()
      }
    },
  )

  it.each([401, 403])(
    'stops an old owner on its latest %i report while ignoring out-of-order denials',
    async (status) => {
      const t = page('https:', 'deliver')
      try {
        t.grant()
        t.setBrowser(true)
        await vi.waitFor(() => expect(t.show).toHaveBeenCalledOnce())
        const toast = t.notifications.latest
        const late = toast?.onclick
        const old = Promise.withResolvers<Response>()
        t.reportResponses.push(old.promise)
        t.window.dispatchEvent(new Event('focus'))
        t.window.dispatchEvent(new Event('blur'))
        old.resolve(new Response(null, { status }))
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        expect(toast?.close).not.toHaveBeenCalled()
        t.reportResponses.push(Promise.resolve(new Response(null, { status })))
        t.window.dispatchEvent(new Event('focus'))
        await vi.waitFor(() => expect(toast?.close).toHaveBeenCalledOnce())
        const count = t.reports.length
        t.window.dispatchEvent(new Event('blur'))
        t.window.dispatchEvent(new Event('focus'))
        expect(t.reports).toHaveLength(count)
        late?.({ isTrusted: true })
        expect(t.openSession).not.toHaveBeenCalled()
        expect(t.endpoints).not.toContain('/dnotify/ack')
      } finally {
        t.dispose()
      }
    },
  )
  it('confirms only a trusted, successful Firefox page click and forgets it on withdrawal', async () => {
    const t = page('https:', 'deliver', false, undefined, {
      userAgent: 'Windows NT 10.0 Firefox/162.0',
    })
    try {
      t.grant()
      t.setBrowser(true)
      await vi.waitFor(() => expect(t.show).toHaveBeenCalledOnce())
      const toast = t.notifications.latest
      toast?.onclick?.({ isTrusted: false })
      expect(t.openSession).not.toHaveBeenCalled()
      expect(toast?.close).not.toHaveBeenCalled()
      expect(t.reports.at(-1)?.clickReady).toBe(false)
      t.workspace(false)
      toast?.onclick?.({ isTrusted: true })
      expect(t.reports.at(-1)?.clickReady).toBe(false)
      t.workspace(true)
      expect(t.openSession).toHaveBeenCalledExactlyOnceWith('precise-session')
      expect(t.reports.at(-1)?.clickReady).not.toBe(false)
      t.setBrowser(false)
      t.setBrowser(true)
      expect(t.reports.at(-1)?.clickReady).toBe(false)
    } finally {
      t.dispose()
    }
  })

  it.each(['opt-out', 'permission', 'pagehide', 'silent-revocation'])(
    'does not replay a parked browser click after %s',
    async (cause) => {
      const t = page('https:', 'deliver')
      try {
        t.grant()
        t.setBrowser(true)
        await vi.waitFor(() => expect(t.show).toHaveBeenCalledOnce())
        t.workspace(false)
        t.notifications.latest?.onclick?.({ isTrusted: true })
        expect(t.openSession).not.toHaveBeenCalled()
        if (cause === 'opt-out') {
          t.setBrowser(false)
          t.setBrowser(true)
        } else if (cause === 'pagehide') t.window.dispatchEvent(new Event('pagehide'))
        else {
          t.notifications.permission = 'denied'
          if (cause === 'permission') {
            t.window.dispatchEvent(new Event('focus'))
            t.grant()
          }
        }
        t.workspace(true)
        expect(t.openSession).not.toHaveBeenCalled()
      } finally {
        t.dispose()
      }
    },
  )

  it('keeps a parked native command independent of browser withdrawal', async () => {
    const t = page('dsh-app:', true)
    try {
      t.workspace(false)
      t.document.hasFocus = () => false
      t.setBrowser(true)
      await vi.waitFor(() => expect(t.window.focus).toHaveBeenCalledOnce())
      t.setBrowser(false)
      t.workspace(true)
      expect(t.openSession).toHaveBeenCalledExactlyOnceWith('precise-session')
    } finally {
      t.dispose()
    }
  })
  it('preserves the DSH history entry when opening a notification link', () => {
    const state = { index: 2 }
    const replaceState = vi.fn()
    vi.stubGlobal('history', { state, replaceState })
    const t = page('https:', 'link')
    try {
      expect(t.openSession).toHaveBeenCalledExactlyOnceWith('linked')
      expect(replaceState).toHaveBeenCalledExactlyOnceWith(state, '', '/?view=one#tab=main')
    } finally {
      t.dispose()
    }
  })

  it('keeps a consumed notification link until the cold DSH tab finishes restoring its session', async () => {
    const listeners = new Set<() => void>()
    let snapshot: SessionListStateLike = { phase: 'pending', ids: [], byId: {} }
    const list = {
      getSnapshot: () => snapshot,
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
    const replaceState = vi.fn()
    vi.stubGlobal('history', { state: null, replaceState })
    const t = page(
      'http:',
      'link',
      false,
      undefined,
      { userAgent: 'Windows NT 10.0 Firefox/156.0' },
      { list, retainInfo: vi.fn() },
    )
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(replaceState).toHaveBeenCalledOnce()
      expect(t.openSession).not.toHaveBeenCalled()
      const select = (id: string) => {
        snapshot = {
          phase: 'ready',
          ids: ['previous', 'linked'],
          byId: { [id]: { retainedBy: { mainView: 1 } } },
        }
        for (const listener of [...listeners]) listener()
      }
      t.openSession.mockImplementation(select)
      select('previous')
      await Promise.resolve()
      expect(t.openSession).toHaveBeenCalledExactlyOnceWith('linked')
      expect(t.reports.at(-1)?.sessionId).toBe('linked')
      expect(t.endpoints).not.toContain('/dnotify/ack')
    } finally {
      t.dispose()
    }
    expect(listeners.size).toBe(0)
  })

  it('helps focus an unfocused desktop on native handoff without reentering the host', async () => {
    const test = page('dsh-app:', true)
    try {
      test.document.hasFocus = () => false
      await vi.waitFor(() => expect(test.openSession).toHaveBeenCalledOnce())
      expect(test.window.focus).toHaveBeenCalledOnce()
      expect(test.endpoints).not.toContain('/dnotify/raise')
    } finally {
      test.dispose()
    }
  })

  it.each(['disabled', 'revoked', 'opted out before storage event'] as const)(
    'retires a visible page notification once access is %s',
    async (reason) => {
      const test = page('https:', 'deliver')
      try {
        test.grant()
        test.setBrowser(true)
        await vi.waitFor(() => expect(test.show).toHaveBeenCalledOnce())
        const toast = test.notifications.latest
        const lateClick = toast?.onclick
        if (!toast || !lateClick) throw new Error('missing notification')
        if (reason === 'disabled') test.setBrowser(false)
        else if (reason === 'opted out before storage event')
          test.window.localStorage.setItem(BROWSER_KEY, 'false')
        else {
          test.notifications.permission = 'denied'
          test.window.dispatchEvent(new Event('focus'))
        }
        lateClick({ isTrusted: true })
        expect(toast.close).toHaveBeenCalledOnce()
        expect(test.openSession).not.toHaveBeenCalled()
        expect(test.window.focus).not.toHaveBeenCalled()
        expect(test.endpoints).not.toContain('/dnotify/ack')
      } finally {
        test.dispose()
      }
    },
  )

  it('withdraws persistent notifications when registration becomes usable after an opt-out', async () => {
    const { serviceWorker } = webWorker()
    const registration = await serviceWorker.getRegistration()
    const getNotifications = vi.fn(async () => [])
    Object.assign(registration, { getNotifications })
    const t = page('https:', 'bound', false, undefined, { serviceWorker })
    try {
      t.grant()
      t.setBrowser(true)
      t.setBrowser(false)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(getNotifications).toHaveBeenCalledOnce()
    } finally {
      t.dispose()
    }
  })

  it('raises a hidden macOS Desktop window and selects the session once without a worker', async () => {
    const { serviceWorker, showNotification } = webWorker()
    const test = page('dsh-app:', 'deliver', false, undefined, {
      userAgent: 'Macintosh Electron',
      platform: 'MacIntel',
      serviceWorker,
    })
    try {
      test.grant()
      test.setBrowser(true)
      test.document.visibilityState = 'hidden'
      await vi.waitFor(() => expect(test.show).toHaveBeenCalledOnce())
      const notification = test.notifications.latest
      const click = notification?.onclick
      if (!click) throw new Error('missing click handler')
      test.window.focus.mockImplementation(() => {
        throw new Error('focus refused')
      })
      click({ isTrusted: true })
      click({ isTrusted: true })
      expect(test.endpoints.filter((path) => path === '/dnotify/raise')).toHaveLength(1)
      expect(test.openSession).toHaveBeenCalledExactlyOnceWith('precise-session')
      expect(test.endpoints.filter((path) => path === '/dnotify/ack')).toHaveLength(1)
      expect(serviceWorker.register).not.toHaveBeenCalled()
      expect(showNotification).not.toHaveBeenCalled()
    } finally {
      test.dispose()
    }
  })

  it('withdraws a failing Electron renderer from later deliveries without resending', async () => {
    const test = page('dsh-app:', 'deliver', false, undefined, { userAgent: 'Macintosh Electron' })
    try {
      test.grant()
      test.setBrowser(true)
      await vi.waitFor(() => expect(test.show).toHaveBeenCalledOnce())
      test.notifications.latest?.onerror?.()
      expect(test.reports.at(-1)).toMatchObject({ runtime: 'desktop', browserReady: false })
      expect(test.show).toHaveBeenCalledOnce()
    } finally {
      test.dispose()
    }
  })

  it.each([
    { userAgent: 'Android', standalone: false },
    { userAgent: 'iPhone', standalone: true },
    { userAgent: 'Macintosh', platform: 'MacIntel', maxTouchPoints: 5, standalone: true },
  ])('uses only the active notification worker on $userAgent', async (device) => {
    const { active, serviceWorker, showNotification } = webWorker()
    const test = page('https:', 'deliver', false, undefined, { ...device, serviceWorker })
    try {
      expect(test.reports[0]?.browserReady).toBe(false)
      test.grant()
      test.setBrowser(true)
      await vi.waitFor(() => expect(showNotification).toHaveBeenCalledOnce())
      expect(test.show).not.toHaveBeenCalled()
      expect(test.reports.at(-1)).toMatchObject({
        runtime: 'web',
        browserReady: true,
        permission: 'granted',
      })
      expect(test.endpoints).not.toContain('/dnotify/raise')
      active.state = 'redundant'
      active.dispatchEvent(new Event('statechange'))
      expect(test.reports.at(-1)?.browserReady).toBe(false)
    } finally {
      test.dispose()
    }
  })

  it('does not advertise a mobile page if another script owns the worker scope', async () => {
    const { active, serviceWorker } = webWorker()
    active.scriptURL = 'https://example.org/other.js'
    const test = page('https:', 'online', false, undefined, { userAgent: 'Android', serviceWorker })
    try {
      test.grant()
      test.setBrowser(true)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(test.reports.at(-1)).toMatchObject({ permission: 'granted', browserReady: false })
      expect(serviceWorker.register).not.toHaveBeenCalled()
    } finally {
      test.dispose()
    }
  })

  it('does not register or display a queued delivery in an ordinary iOS tab', async () => {
    const { serviceWorker, showNotification } = webWorker()
    const test = page('https:', 'deliver', false, undefined, { userAgent: 'iPhone', serviceWorker })
    try {
      test.grant()
      test.setBrowser(true)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(test.reports.at(-1)).toMatchObject({ permission: 'unsupported', browserReady: false })
      expect(serviceWorker.register).not.toHaveBeenCalled()
      expect(test.show).not.toHaveBeenCalled()
      expect(showNotification).not.toHaveBeenCalled()
    } finally {
      test.dispose()
    }
  })

  it.each(['http:', 'https:'] as const)(
    'keeps the macOS page path on %s and handles an early error once',
    async (protocol) => {
      const { serviceWorker, showNotification } = webWorker(
        protocol === 'http:' ? 'http://localhost' : 'https://example.org',
      )
      const test = page(protocol, 'deliver', false, undefined, {
        userAgent: 'Macintosh',
        platform: 'MacIntel',
        maxTouchPoints: 0,
        serviceWorker,
      })
      try {
        test.grant()
        test.setBrowser(true)
        await vi.waitFor(() => expect(test.show).toHaveBeenCalledOnce())
        expect(showNotification).not.toHaveBeenCalled()
        test.notifications.latest?.onerror?.()
        test.notifications.latest?.onerror?.()
        await vi.waitFor(() => expect(showNotification).toHaveBeenCalledOnce())
        expect(test.endpoints).not.toContain('/dnotify/raise')
      } finally {
        test.dispose()
      }
    },
  )
})

describe('the page client notification permission', () => {
  const custom = `pcm1:${btoa('ab'.repeat(480))}`
  it.each([
    ['silent', true, 'http:'],
    ['system', false, 'http:'],
    ['knock', true, 'http:'],
    ['knock', false, 'https:'],
    ['silent', false, 'https:'],
    [custom, true, 'http:'],
    [custom, false, 'https:'],
  ] as const)(
    'applies the configured sound according to confirmed access (case %#)',
    async (sound, silent, protocol) => {
      const audio = vi.fn(function blockedAudio() {
        throw new Error('blocked')
      })
      vi.stubGlobal('AudioContext', audio)
      const test = page(protocol, 'bound')
      try {
        test.grant()
        test.setBrowser(true)
        test.setSound(sound)
        await vi.waitFor(() =>
          expect(test.reports.some((r) => r.streamSeq !== undefined)).toBe(true),
        )
        test.deliverSound()
        await vi.waitFor(() => expect(test.show).toHaveBeenCalledOnce())
        expect(test.show.mock.calls[0]?.[0]).toMatchObject({ silent })
        expect(audio).not.toHaveBeenCalled()
        const displayed = test.show.mock.calls[0]?.[1]
        if (!displayed) throw new Error('missing notification')
        displayed()
        displayed()
        expect(audio).toHaveBeenCalledTimes(sound !== 'silent' && silent ? 1 : 0)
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
      test.setSound(custom)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(test.reports).toHaveLength(count)
      test.setBrowser(true)
      expect(test.reports.at(-1)).not.toHaveProperty('sound')
      expect(JSON.stringify(test.reports)).not.toContain('pcm1:')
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

  it('tags reports only after hello and changes the tag on a bfcache restore', async () => {
    const test = page('https:', 'bound')
    try {
      expect(test.reports[0]).not.toHaveProperty('streamSeq')
      expect(test.endpoints.some((url) => url.includes('&bindReports=1'))).toBe(true)
      await vi.waitFor(() => expect(test.reports.at(-1)).toMatchObject({ streamSeq: 1 }))
      test.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
      await vi.waitFor(() =>
        expect(test.reports.at(-1)).toMatchObject({ streamSeq: 2, resume: true }),
      )
      test.window.dispatchEvent(new Event('blur'))
      expect(test.reports.at(-1)).toMatchObject({ streamSeq: 2 })
    } finally {
      test.dispose()
    }
  })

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
