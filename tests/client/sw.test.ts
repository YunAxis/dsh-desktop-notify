// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientContext } from '../../src/client/dsh-ctx.ts'
import { openTarget } from '../../src/client/navigate.ts'
import {
  type NotificationRegistration,
  type ShowNotificationOptions,
  showDelivery,
} from '../../src/client/notify.ts'
import { handleNotificationClick, type NotificationClickPort } from '../../src/client/sw-click.ts'
import { parseNavigateMessage } from '../../src/client/sw-message.ts'
import type {
  NavigateMessage,
  NotificationClickData,
  SwNotificationClickEvent,
  SwWindowClient,
} from '../../src/client/sw-types.ts'
import type { AckReport, Delivery } from '../../src/shared/contract.ts'

const ORIGIN = 'https://dsh.example.test'
const DELIVERY_ID = 'd_0123456789abcdef'
const CLICK_ID = 'c_0000000000000001'
const DEEP_LINK = `${ORIGIN}/#dsh-notify=session%3Aabc-1`

afterEach(() => {
  vi.unstubAllGlobals()
})

const DELIVERY: Delivery = {
  deliveryId: DELIVERY_ID,
  target: { kind: 'session', sessionId: 'abc-1' },
  title: 'Build finished',
  body: 'The task completed.',
  tag: `ddn:${DELIVERY_ID}`,
  createdAtMs: 1_767_225_600_000,
  deepLink: DEEP_LINK,
}

interface TestWindow extends SwWindowClient {
  readonly messages: unknown[]
}

function makeWindow(url: string, focused = false, response: string | null = 'ready'): TestWindow {
  const messages: unknown[] = []
  return {
    url,
    focused,
    messages,
    focus: async () => undefined,
    postMessage: (message, ports) => {
      messages.push(message)
      const channel = ports?.[0]
      if (!channel) return
      if (response !== null) channel.postMessage(response)
      channel.close()
    },
  }
}

interface ClickHarness {
  readonly port: NotificationClickPort
  readonly acks: AckReport[]
  readonly opened: string[]
  readonly focused: SwWindowClient[]
  readonly posted: { readonly window: SwWindowClient; readonly message: NavigateMessage }[]
}

function makePort(options: {
  windows?: readonly SwWindowClient[]
  focus?: (window: SwWindowClient) => Promise<boolean>
  post?: (window: SwWindowClient, message: NavigateMessage) => void
  open?: (url: string) => Promise<SwWindowClient | null>
  ack?: (report: AckReport) => Promise<void>
  now?: () => number
}): ClickHarness {
  const acks: AckReport[] = []
  const opened: string[] = []
  const focused: SwWindowClient[] = []
  const posted: { readonly window: SwWindowClient; readonly message: NavigateMessage }[] = []
  const port: NotificationClickPort = {
    origin: ORIGIN,
    matchAllWindows: async () => options.windows ?? [],
    focusWindow: async (window) => {
      focused.push(window)
      return await (options.focus ?? (async () => true))(window)
    },
    postMessage: ({ window }, message) => {
      posted.push({ window, message })
      options.post?.(window, message)
    },
    openWindow: async (url) => {
      opened.push(url)
      return await (options.open ?? (async (target) => makeWindow(target)))(url)
    },
    postAck: async (report) => {
      acks.push(report)
      await (options.ack ?? (async () => undefined))(report)
    },
    now: options.now ?? (() => 1_000),
  }
  return { port, acks, opened, focused, posted }
}

function clickData(clickId: string): NotificationClickData {
  return { deliveryId: DELIVERY_ID, clickId, target: 'session:abc-1', deepLink: DEEP_LINK }
}

function clickEvent(
  data: unknown,
  tag = `ddn:${DELIVERY_ID}`,
): { readonly event: SwNotificationClickEvent; readonly wasClosed: () => boolean } {
  let closed = false
  return {
    event: {
      isTrusted: true,
      notification: {
        tag,
        data,
        close: () => {
          closed = true
        },
      },
      waitUntil: () => undefined,
    },
    wasClosed: () => closed,
  }
}

describe('notification click orchestration', () => {
  it('skips a focused root without a receiver and sends no target in a probe', async () => {
    const login = makeWindow(`${ORIGIN}/?login`, true, null)
    const app = makeWindow(ORIGIN)
    const frame = { ...makeWindow(ORIGIN, true), frameType: 'nested' as const }
    const t = makePort({ windows: [frame, login, app] })
    await handleNotificationClick(t.port, clickEvent(clickData('c_0ff1000000000001')).event)
    expect(t.focused).toEqual([app])
    expect(t.posted.map((item) => item.window)).toEqual([app])
    expect(frame.messages).toEqual([])
    expect(login.messages).toEqual(['ddn:probe'])
    expect(app.messages).toEqual(['ddn:probe'])
    expect(t.acks).toEqual([])
    expect(t.opened).toEqual([])
  })

  it('does not reopen a link when the app explicitly declines browser clicks', async () => {
    const t = makePort({ windows: [makeWindow(ORIGIN, true, 'blocked')] })
    await handleNotificationClick(t.port, clickEvent(clickData('c_0ff1000000000002')).event)
    expect(t.posted).toEqual([])
    expect(t.focused).toEqual([])
    expect(t.opened).toEqual([])
  })

  it('uses one deadline for silent tabs, including a late focused tab in the probe budget', async () => {
    vi.useFakeTimers()
    try {
      const tabs = Array.from({ length: 64 }, () => makeWindow(ORIGIN, false, null))
      const last = makeWindow(ORIGIN, true, null)
      const t = makePort({ windows: [...tabs, last] })
      const clicked = handleNotificationClick(
        t.port,
        clickEvent(clickData('c_0ff1000000000005')).event,
      )
      await vi.advanceTimersByTimeAsync(249)
      expect(tabs.flatMap((tab) => tab.messages)).toHaveLength(7)
      expect(last.messages).toEqual(['ddn:probe'])
      expect(t.opened).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      await clicked
      expect(t.opened).toEqual([DEEP_LINK])
      expect(t.posted).toEqual([])
      expect(t.acks).toMatchObject([{ result: 'no-window' }])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('continues past a detached window and ignores non-protocol replies', async () => {
    const gone = {
      ...makeWindow(ORIGIN, true),
      postMessage() {
        throw new Error('detached')
      },
    }
    const other = makeWindow(ORIGIN, false, 'ddn:navigate')
    const app = makeWindow(ORIGIN)
    const t = makePort({ windows: [gone, other, app] })
    await handleNotificationClick(t.port, clickEvent(clickData('c_0ff1000000000006')).event)
    expect(t.focused).toEqual([app])
    expect(t.posted).toHaveLength(1)
    expect(t.opened).toEqual([])
  })

  it('rechecks worker permission even after a positive page reply', async () => {
    let allowed = true
    const app = makeWindow(ORIGIN)
    const t = makePort({
      windows: [
        {
          ...app,
          postMessage(message, ports) {
            app.postMessage(message, ports)
            allowed = false
          },
        },
      ],
    })
    await handleNotificationClick(
      { ...t.port, allowed: () => allowed },
      clickEvent(clickData('c_0ff1000000000007')).event,
    )
    expect(app.messages).toEqual(['ddn:probe'])
    expect(t.posted).toEqual([])
    expect(t.focused).toEqual([])
    expect(t.opened).toEqual([])
  })

  it('aborts a pending probe when a newer click opens an external link', async () => {
    const probe = Promise.withResolvers<MessagePort>()
    const t = makePort({
      windows: [
        {
          ...makeWindow(ORIGIN),
          postMessage(_, ports) {
            if (ports[0]) probe.resolve(ports[0])
          },
        },
      ],
    })
    const pending = handleNotificationClick(
      t.port,
      clickEvent(clickData('c_0ff1000000000008')).event,
    )
    const channel = await probe.promise
    const url = 'https://example.com/'
    const target = `url:${encodeURIComponent(url)}`
    await handleNotificationClick(
      t.port,
      clickEvent({
        ...clickData('c_0ff1000000000009'),
        target,
        deepLink: `${ORIGIN}/#dsh-notify=${encodeURIComponent(target)}`,
      }).event,
    )
    channel.postMessage('ready')
    channel.close()
    await pending
    expect(t.focused).toEqual([])
    expect(t.posted).toEqual([])
    expect(t.opened).toEqual([url])
    expect(t.acks).toMatchObject([{ targetKind: 'url' }])
  })

  it('never lets an out-of-order lookup displace the newer click', async () => {
    const lookup = Promise.withResolvers<SwWindowClient[]>()
    const app = makeWindow(ORIGIN)
    const t = makePort({ windows: [app] })
    const older = handleNotificationClick(
      { ...t.port, matchAllWindows: () => lookup.promise },
      clickEvent(clickData('c_0ff1000000000003')).event,
    )
    await handleNotificationClick(t.port, clickEvent(clickData('c_0ff1000000000004')).event)
    lookup.resolve([app])
    await older
    expect(t.posted.map(({ message }) => message.clickId)).toEqual(['c_0ff1000000000004'])
    expect(t.focused).toEqual([app])
    expect(t.opened).toEqual([])
  })

  it('given a same-origin window when clicked then it focuses that window and posts the target', async () => {
    const otherOrigin = makeWindow('http://127.0.0.1:9999/#/session/abc-1')
    const target = makeWindow(`${ORIGIN}/#/session/abc-1`)
    const harness = makePort({ windows: [otherOrigin, target] })
    const { event, wasClosed } = clickEvent(clickData(CLICK_ID))

    await handleNotificationClick(harness.port, event)

    expect(wasClosed()).toBe(true)
    expect(harness.focused).toHaveLength(1)
    expect(harness.focused[0]).toBe(target)
    expect(harness.opened).toEqual([])
    expect(harness.posted).toHaveLength(1)
    expect(harness.posted[0]?.window).toBe(target)
    expect(harness.posted[0]?.message).toEqual({
      type: 'ddn:navigate',
      clickId: CLICK_ID,
      deliveryId: DELIVERY_ID,
      target: 'session:abc-1',
    })
    // The page acks the real `openSession` outcome under this click id; a
    // worker ack here would win the host's idempotency check and hide it.
    expect(harness.acks).toEqual([])
  })

  it('passes the ChatGPT notification click through the worker to the plugin detail', async () => {
    const harness = makePort({ windows: [makeWindow(`${ORIGIN}/`)] })
    const data = {
      ...clickData('c_00000000c0d3caf3'),
      target: 'page:dsh-chatgpt-sub',
      deepLink: `${ORIGIN}/#dsh-notify=page%3Adsh-chatgpt-sub`,
    }
    await handleNotificationClick(harness.port, clickEvent(data).event)
    const parsed = parseNavigateMessage(harness.posted[0]?.message)
    expect(parsed?.target).toEqual({ kind: 'page', page: 'dsh-chatgpt-sub' })
    if (parsed === null) throw new Error('missing or invalid worker navigation')
    const openBundle = vi.fn()
    const openList = vi.fn()
    const ctx: ClientContext = {
      get: (name) => (name === 'pluginNavigation' ? { openList, openBundle } : undefined),
      effect: () => () => undefined,
      on: () => () => undefined,
    }
    expect(openTarget(ctx, parsed.target)).toEqual({ ok: true })
    expect(openBundle).toHaveBeenCalledExactlyOnceWith('dsh-chatgpt-sub')
    expect(openList).not.toHaveBeenCalled()
    expect(harness.opened).toEqual([])
  })

  it('given two same-origin windows when one is focused then it reuses that window', async () => {
    const first = makeWindow(`${ORIGIN}/#/session/first`)
    const active = makeWindow(`${ORIGIN}/#/session/active`, true)
    const harness = makePort({ windows: [first, active] })

    await handleNotificationClick(harness.port, clickEvent(clickData('c_0000000000000002')).event)

    expect(harness.focused).toHaveLength(1)
    expect(harness.focused[0]).toBe(active)
  })

  it('given no same-origin window when clicked then it opens the deep link and acks no-window', async () => {
    const harness = makePort({ windows: [makeWindow('http://127.0.0.1:9999/')] })

    await handleNotificationClick(harness.port, clickEvent(clickData('c_0000000000000003')).event)

    expect(harness.focused).toEqual([])
    expect(harness.posted).toEqual([])
    expect(harness.opened).toEqual([DEEP_LINK])
    expect(harness.acks).toEqual([
      {
        clickId: 'c_0000000000000003',
        deliveryId: DELIVERY_ID,
        entry: 'browser-sw',
        result: 'no-window',
        detail: 'session',
        targetKind: 'session',
      },
    ])
  })

  it('given a URL target when clicked then it opens the external URL directly', async () => {
    const existingPage = makeWindow(`${ORIGIN}/#/session/other`)
    const harness = makePort({ windows: [existingPage] })
    const target = `url:${encodeURIComponent('https://example.com/runbook')}`
    const data = {
      ...clickData('c_000000000000000e'),
      target,
      deepLink: `${ORIGIN}/#dsh-notify=${encodeURIComponent(target)}`,
    }
    await handleNotificationClick(harness.port, clickEvent(data).event)

    expect(harness.opened).toEqual(['https://example.com/runbook'])
    expect(harness.focused).toEqual([])
    expect(harness.posted).toEqual([])
    expect(harness.acks).toEqual([
      {
        clickId: 'c_000000000000000e',
        deliveryId: DELIVERY_ID,
        entry: 'browser-sw',
        result: 'navigated',
        detail: 'url',
        targetKind: 'url',
      },
    ])
  })

  it('does not report an opaque cross-origin window as failed or confirmed', async () => {
    const t = makePort({ open: async () => null })
    const target = `url:${encodeURIComponent('https://other.example.com/path')}`
    const base = { ...clickData('c_a12f000000000001'), target }
    const data = { ...base, deepLink: `${ORIGIN}/#dsh-notify=${encodeURIComponent(target)}` }
    await handleNotificationClick(t.port, clickEvent(base).event)
    await handleNotificationClick(t.port, { ...clickEvent(data).event, isTrusted: false })
    expect(t.opened).toEqual([])
    await handleNotificationClick(t.port, clickEvent(data).event)
    expect(t.opened).toEqual(['https://other.example.com/path'])
    expect(t.acks).toMatchObject([{ result: 'open-unconfirmed', targetKind: 'url' }])
  })

  it('handles a synchronous window enumeration failure like a rejected lookup', async () => {
    const t = makePort({})
    await handleNotificationClick(
      {
        ...t.port,
        matchAllWindows: () => {
          throw new Error('denied')
        },
      },
      clickEvent(clickData('c_b000000000000001')).event,
    )
    expect(t.opened).toEqual([DEEP_LINK])
  })

  it('ends a stalled lookup, open and acknowledgement without replaying late results', async () => {
    vi.useFakeTimers()
    try {
      const lookup = Promise.withResolvers<SwWindowClient[]>()
      const open = Promise.withResolvers<SwWindowClient>()
      const ack = Promise.withResolvers<void>()
      const t = makePort({ open: () => open.promise, ack: () => ack.promise })
      const done = vi.fn()
      const pending = handleNotificationClick(
        { ...t.port, matchAllWindows: () => lookup.promise },
        clickEvent(clickData('c_a000000000000002')).event,
      ).then(done)
      await vi.advanceTimersByTimeAsync(9000)
      expect(done).toHaveBeenCalledOnce()
      expect(t.opened).toEqual([DEEP_LINK])
      expect(t.acks).toMatchObject([{ result: 'open-unconfirmed' }])
      const late = makeWindow(ORIGIN)
      lookup.resolve([late])
      open.resolve(late)
      ack.resolve()
      await pending
      expect(t.posted).toHaveLength(0)
      expect(t.acks).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('given the browser returns no client for openWindow then it acks open-failed', async () => {
    const harness = makePort({ windows: [], open: async () => null })
    await handleNotificationClick(harness.port, clickEvent(clickData('c_000000000000000f')).event)
    expect(harness.acks[0]?.result).toBe('open-failed')
  })

  it('given matchAll fails when clicked then it still opens the deep link', async () => {
    const harness = makePort({ windows: [] })
    const port: NotificationClickPort = {
      ...harness.port,
      matchAllWindows: async () => {
        throw new Error('clients unavailable')
      },
    }

    await handleNotificationClick(port, clickEvent(clickData('c_000000000000000c')).event)

    expect(harness.opened).toHaveLength(1)
    expect(harness.acks[0]?.result).toBe('no-window')
  })

  it('given a deep link outside http and https then the click is ignored', async () => {
    const harness = makePort({ windows: [] })
    const data = { ...clickData('c_000000000000000d'), deepLink: 'javascript:alert(1)' }
    const { event, wasClosed } = clickEvent(data)

    await handleNotificationClick(harness.port, event)

    expect(wasClosed()).toBe(false)
    expect(harness.acks).toEqual([])
    expect(harness.opened).toEqual([])
  })

  it.each([true, false])(
    'does not navigate after notification permission is withdrawn during window lookup (attached %s)',
    async (attached) => {
      const t = makePort({})
      const event = clickEvent(
        clickData(attached ? 'c_8888123400000001' : 'c_8888123400000002'),
      ).event
      let permitted = true
      await handleNotificationClick(
        {
          ...t.port,
          allowed: () => permitted,
          matchAllWindows: async () => {
            permitted = false
            return attached ? [makeWindow(ORIGIN)] : []
          },
        },
        event,
      )
      expect(t.focused).toEqual([])
      expect(t.posted).toEqual([])
      expect(t.opened).toEqual([])
    },
  )

  it('delivers once even if a mobile window never settles its focus request', async () => {
    vi.useFakeTimers()
    try {
      const target = makeWindow(`${ORIGIN}/`)
      const stalled = Promise.withResolvers<boolean>()
      const harness = makePort({ windows: [target], focus: () => stalled.promise })
      const click = handleNotificationClick(
        harness.port,
        clickEvent(clickData('c_9374567800000001')).event,
      )
      // Let the real MessagePort run before advancing the mocked focus deadline.
      await vi.waitFor(() => expect(harness.posted).toHaveLength(1), { interval: 1 })
      await vi.advanceTimersByTimeAsync(1500)
      expect(harness.posted).toHaveLength(1)
      await click
      stalled.resolve(true)
      expect(vi.getTimerCount()).toBe(0)
      expect(harness.opened).toHaveLength(0)
      expect(harness.acks).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('given the browser refuses focus when clicked then it still posts the target without an ack', async () => {
    const target = makeWindow(`${ORIGIN}/#/session/abc-1`)
    const harness = makePort({
      windows: [target],
      focus: async () => {
        throw new Error('focus needs a notification click')
      },
    })

    await handleNotificationClick(harness.port, clickEvent(clickData('c_0000000000000004')).event)

    expect(harness.posted).toHaveLength(1)
    expect(harness.acks).toEqual([])
  })

  it('given the window is gone when the message is posted then it acks focus-failed', async () => {
    const target = makeWindow(`${ORIGIN}/#/session/abc-1`)
    const harness = makePort({
      windows: [target],
      post: () => {
        throw new Error('client detached')
      },
    })

    await handleNotificationClick(harness.port, clickEvent(clickData('c_0000000000000005')).event)

    expect(harness.posted).toHaveLength(1)
    expect(harness.acks[0]?.result).toBe('focus-failed')
  })

  it('dispatches and acknowledges once even if the browser refuses to close the notification', async () => {
    const harness = makePort({ windows: [] })
    const { event } = clickEvent(clickData('c_c105ed0000000001'))
    vi.spyOn(event.notification, 'close').mockImplementation(() => {
      throw new Error('close failed')
    })
    await handleNotificationClick(harness.port, event)
    await handleNotificationClick(harness.port, event)
    expect(harness.opened).toEqual([DEEP_LINK])
    expect(harness.acks).toMatchObject([{ result: 'no-window' }])
  })

  it('given the same clickId twice then only the first dispatch acts', async () => {
    const harness = makePort({ windows: [] })
    const data = clickData('c_0000000000000006')

    await handleNotificationClick(harness.port, clickEvent(data).event)
    await handleNotificationClick(harness.port, clickEvent(data).event)

    expect(harness.opened).toHaveLength(1)
    expect(harness.acks).toHaveLength(1)
  })

  it('ignores an internal click unless the link matches this origin, root, and target', async () => {
    const harness = makePort({ windows: [makeWindow(`${ORIGIN}/`)] })
    const data = clickData('c_0000000000000010')
    for (const deepLink of [
      'https://other.example.test/#dsh-notify=session%3Aabc-1',
      `${ORIGIN}/other#dsh-notify=session%3Aabc-1`,
      `${ORIGIN}/?mode=other#dsh-notify=session%3Aabc-1`,
      `${ORIGIN}/#dsh-notify=session%3Adifferent`,
    ]) {
      const { event, wasClosed } = clickEvent({ ...data, deepLink })
      await handleNotificationClick(harness.port, event)
      expect(wasClosed()).toBe(false)
    }
    expect(harness.opened).toEqual([])
    expect(harness.posted).toEqual([])
    expect(harness.acks).toEqual([])
  })

  it('selects a DSH root window instead of an unrelated same-origin page', async () => {
    const unrelated = makeWindow(`${ORIGIN}/other`, true)
    const app = makeWindow(`${ORIGIN}/#/session/existing`)
    const harness = makePort({ windows: [unrelated, app] })

    await handleNotificationClick(harness.port, clickEvent(clickData('c_0000000000000011')).event)

    expect(harness.focused).toEqual([app])
  })

  it('ignores a tag that names a different delivery', async () => {
    const harness = makePort({})
    const { event, wasClosed } = clickEvent(
      clickData('c_0000000000000012'),
      'ddn:d_0000000000000000',
    )

    await handleNotificationClick(harness.port, event)

    expect(wasClosed()).toBe(false)
    expect(harness.opened).toEqual([])
    expect(harness.acks).toEqual([])
  })

  it('given a notification with another plugin tag then it is ignored', async () => {
    const harness = makePort({ windows: [] })
    const { event, wasClosed } = clickEvent(clickData('c_0000000000000007'), 'other-plugin')

    await handleNotificationClick(harness.port, event)

    expect(wasClosed()).toBe(false)
    expect(harness.acks).toEqual([])
    expect(harness.opened).toEqual([])
  })

  it('given notification data outside the click contract then it is ignored', async () => {
    const harness = makePort({ windows: [] })
    const { event, wasClosed } = clickEvent({ deliveryId: DELIVERY_ID, clickId: 'not-a-click-id' })

    await handleNotificationClick(harness.port, event)

    expect(wasClosed()).toBe(false)
    expect(harness.acks).toEqual([])
  })

  it('given openWindow fails then it acks open-failed', async () => {
    const harness = makePort({
      windows: [],
      open: async () => {
        throw new Error('window blocked')
      },
    })

    await handleNotificationClick(harness.port, clickEvent(clickData('c_0000000000000009')).event)

    expect(harness.acks[0]?.result).toBe('open-failed')
  })

  it('given a targetless notification then it only closes the notification', async () => {
    const harness = makePort({ windows: [] })
    const { event, wasClosed } = clickEvent({
      deliveryId: DELIVERY_ID,
      clickId: 'c_000000000000000a',
      target: 'none',
      deepLink: `${ORIGIN}/#dsh-notify=none`,
    })

    await handleNotificationClick(harness.port, event)

    expect(wasClosed()).toBe(true)
    expect(harness.focused).toEqual([])
    expect(harness.opened).toEqual([])
    expect(harness.acks).toEqual([])
  })

  it('given the ack endpoint fails then the click still resolves', async () => {
    const harness = makePort({
      windows: [],
      ack: async () => {
        throw new Error('401')
      },
    })

    await expect(
      handleNotificationClick(harness.port, clickEvent(clickData('c_000000000000000b')).event),
    ).resolves.toBeUndefined()
    expect(harness.opened).toHaveLength(1)
  })
})

describe('target execution', () => {
  function clientContext(services: Record<string, unknown>): ClientContext {
    return {
      effect: () => () => undefined,
      get: (name) => services[name],
      on: () => () => undefined,
    }
  }

  it('given a session target and a ready workspace then it selects that session', () => {
    const selected: string[] = []
    const ctx = clientContext({
      uiWorkspace: {
        openSession: (sessionId: string) => {
          selected.push(sessionId)
        },
      },
    })

    expect(openTarget(ctx, { kind: 'session', sessionId: 'abc-1' })).toEqual({ ok: true })
    expect(selected).toEqual(['abc-1'])
  })

  it('given a session target before the workspace mounts then it reports not-ready', () => {
    expect(openTarget(clientContext({}), { kind: 'session', sessionId: 'abc-1' })).toEqual({
      ok: false,
      reason: 'not-ready',
    })
  })

  it('given the session is unknown to the client then it reports session-failed', () => {
    const ctx = clientContext({
      uiWorkspace: {
        openSession: () => {
          throw new Error('unknown session')
        },
      },
    })

    expect(openTarget(ctx, { kind: 'session', sessionId: 'gone' })).toEqual({
      ok: false,
      reason: 'session-failed',
    })
  })

  it('given the plugins page and the plugin manager service then it opens the list', () => {
    let opened = 0
    const ctx = clientContext({
      pluginNavigation: {
        openList: () => {
          opened += 1
        },
      },
    })

    expect(openTarget(ctx, { kind: 'page', page: 'plugins' })).toEqual({ ok: true })
    expect(opened).toBe(1)
  })

  it('opens the ChatGPT plugin detail instead of the list', () => {
    const openBundle = vi.fn()
    const openList = vi.fn()
    const ctx = clientContext({ pluginNavigation: { openList, openBundle } })
    expect(openTarget(ctx, { kind: 'page', page: 'dsh-chatgpt-sub' })).toEqual({ ok: true })
    expect(openBundle).toHaveBeenCalledExactlyOnceWith('dsh-chatgpt-sub')
    expect(openList).not.toHaveBeenCalled()
    expect(openTarget(ctx, { kind: 'page', page: 'plugins' })).toEqual({ ok: true })
    expect(openList).toHaveBeenCalledOnce()
  })

  it.each(['missing', 'throws'] as const)(
    'falls back to the list if bundle navigation %s',
    (mode) => {
      const openList = vi.fn()
      const openBundle =
        mode === 'missing'
          ? undefined
          : () => {
              throw new Error('detail unavailable')
            }
      const ctx = clientContext({ pluginNavigation: { openList, openBundle } })
      expect(openTarget(ctx, { kind: 'page', page: 'dsh-chatgpt-sub' })).toEqual({ ok: true })
      expect(openList).toHaveBeenCalledOnce()
    },
  )

  it('given the plugins page before the plugin manager mounts then it waits for that service', () => {
    expect(openTarget(clientContext({}), { kind: 'page', page: 'plugins' })).toEqual({
      ok: false,
      reason: 'not-ready',
    })
  })

  it('given the settings-plugins page then it reports no-page-api without opening the plugins list', () => {
    let opened = 0
    const ctx = clientContext({
      pluginNavigation: {
        openList: () => {
          opened += 1
        },
      },
    })

    expect(openTarget(ctx, { kind: 'page', page: 'settings-plugins' })).toEqual({
      ok: false,
      reason: 'no-page-api',
    })
    expect(opened).toBe(0)
  })

  it('given an external url target then it opens a new window without an opener', () => {
    const calls: { readonly url: string; readonly target: string; readonly features: string }[] = []
    vi.stubGlobal('window', {
      open: (url: string, target: string, features: string) => {
        calls.push({ url, target, features })
        return null
      },
    })

    expect(
      openTarget(clientContext({}), { kind: 'url', url: 'https://example.com/a?b=1' }),
    ).toEqual({
      ok: true,
    })
    expect(calls).toEqual([
      { url: 'https://example.com/a?b=1', target: '_blank', features: 'noopener' },
    ])
  })

  it('reports a blocked external launch without losing the click outcome', () => {
    vi.stubGlobal('window', {
      open() {
        throw new Error('refused')
      },
    })
    expect(openTarget(clientContext({}), { kind: 'url', url: 'https://example.com/' })).toEqual({
      ok: false,
      reason: 'no-window',
    })
  })

  it('given no browser window then an external url target reports no-window', () => {
    expect(openTarget(clientContext({}), { kind: 'url', url: 'https://example.com/' })).toEqual({
      ok: false,
      reason: 'no-window',
    })
  })
})

describe('notification presentation', () => {
  interface ShowCall {
    readonly title: string
    readonly options: ShowNotificationOptions
  }

  function fakeRegistration(): {
    readonly registration: NotificationRegistration
    readonly calls: ShowCall[]
  } {
    const calls: ShowCall[] = []
    return {
      calls,
      registration: {
        showNotification: async (title, options) => {
          calls.push({ title, options })
        },
      },
    }
  }

  it('given the permission is denied then it reports permission-denied without showing', async () => {
    vi.stubGlobal('Notification', { permission: 'denied' })
    const { registration, calls } = fakeRegistration()

    expect(await showDelivery(registration, DELIVERY, ORIGIN)).toEqual({
      shown: false,
      reason: 'permission-denied',
    })
    expect(calls).toEqual([])
  })

  it('given the permission was never asked then it reports permission-default', async () => {
    vi.stubGlobal('Notification', { permission: 'default' })
    const { registration, calls } = fakeRegistration()

    expect(await showDelivery(registration, DELIVERY, ORIGIN)).toEqual({
      shown: false,
      reason: 'permission-default',
    })
    expect(calls).toEqual([])
  })

  it('given the browser has no Notification API then it reports unsupported', async () => {
    vi.stubGlobal('Notification', undefined)
    const { registration, calls } = fakeRegistration()

    expect(await showDelivery(registration, DELIVERY, ORIGIN)).toEqual({
      shown: false,
      reason: 'unsupported',
    })
    expect(calls).toEqual([])
  })

  it('given permission when showing a delivery then the tag and the click data follow the contract', async () => {
    vi.stubGlobal('Notification', { permission: 'granted' })
    const { registration, calls } = fakeRegistration()

    const delivery = { ...DELIVERY, deepLink: 'https://other.example.test/' }
    expect(await showDelivery(registration, delivery, ORIGIN)).toEqual({ shown: true })

    const [call] = calls
    expect(call?.title).toBe('Build finished')
    expect(call?.options.body).toBe('The task completed.')
    expect(call?.options.tag).toBe(DELIVERY.tag)
    expect(call?.options.renotify).toBe(false)
    const data = call?.options.data as NotificationClickData | undefined
    expect(Object.keys(data ?? {}).sort()).toEqual(['clickId', 'deepLink', 'deliveryId', 'target'])
    expect(data?.deliveryId).toBe(DELIVERY_ID)
    expect(data?.target).toBe('session:abc-1')
    expect(data?.deepLink).toBe(DEEP_LINK)
    expect(data?.clickId).toMatch(/^c_[0-9a-f]{16}$/)
  })

  it('given two deliveries with the same tag then both keep that tag so the browser replaces the notification', async () => {
    vi.stubGlobal('Notification', { permission: 'granted' })
    const { registration, calls } = fakeRegistration()

    await showDelivery(registration, DELIVERY, ORIGIN)
    await showDelivery(registration, { ...DELIVERY, title: 'Build finished again' }, ORIGIN)

    expect(calls.map((call) => call.options.tag)).toEqual([DELIVERY.tag, DELIVERY.tag])
  })

  it('given showNotification rejects then it reports show-failed', async () => {
    vi.stubGlobal('Notification', { permission: 'granted' })
    const registration: NotificationRegistration = {
      showNotification: async () => {
        throw new Error('not allowed')
      },
    }

    expect(await showDelivery(registration, DELIVERY, ORIGIN)).toEqual({
      shown: false,
      reason: 'show-failed',
    })
  })
})
