// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { compose } from '../../src/host/composition.ts'
import { parseConfig } from '../../src/host/config.ts'
import { DesktopInbox } from '../../src/host/desktop-inbox.ts'
import { asHostContext, type HostContext, type WebRouteLike } from '../../src/host/dsh.ts'
import type { NotificationBackend } from '../../src/host/native/backend.ts'
import { selectBackend } from '../../src/host/native/select.ts'
import { apply } from '../../src/host/plugin.ts'
import { NOTIFY_API_VERSION } from '../../src/shared/api.ts'
import type { PageReport, PageReportResponse, StatusSnapshot } from '../../src/shared/contract.ts'
import { NOTIFICATION_KINDS } from '../../src/shared/kinds.ts'
import { FakeResponse, fakeRequest } from './fake-http.ts'

vi.mock('../../src/host/native/select.ts', () => ({ selectBackend: vi.fn() }))

beforeEach(() => {
  vi.mocked(selectBackend).mockReset().mockReturnValue(null)
})

function mockNativeBackend(
  kind: NotificationBackend['kind'] = 'linux-dbus',
  probeReason = 'backend-internal-failure',
) {
  const probe = vi.fn<NotificationBackend['probe']>().mockResolvedValue(true)
  const show = vi.fn<NotificationBackend['show']>().mockResolvedValue({ ok: true })
  vi.mocked(selectBackend).mockReturnValue({
    kind,
    probe,
    show,
    unavailable: () => probeReason,
    dispose: async () => undefined,
  })
  return { probe, show }
}

interface Harness {
  readonly ctx: HostContext
  readonly routes: WebRouteLike[]
  readonly events: string[]
  readonly logs: string[]
  readonly provided: Map<string, unknown>
  readonly disposeAll: () => void
}

function harness(
  home: string,
  services: Record<string, unknown> = {},
  bindOrigin = 'http://127.0.0.1:1',
): Harness {
  const routes: WebRouteLike[] = []
  const events: string[] = []
  const logs: string[] = []
  const disposers: (() => void)[] = []
  const provided = new Map<string, unknown>()
  const ctx: HostContext = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
      getOrigin: () => bindOrigin,
    },
    logger: {
      debug: () => undefined,
      info: (_fields, message) => {
        logs.push(message)
      },
      warn: () => undefined,
      error: () => undefined,
    },
    effect: (execute) => {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
      return () => {
        const index = disposers.indexOf(dispose as () => void)
        if (index >= 0) disposers.splice(index, 1)
        if (typeof dispose === 'function') dispose()
      }
    },
    on: (event) => {
      events.push(event)
      return () => {
        const index = events.indexOf(event)
        if (index >= 0) events.splice(index, 1)
      }
    },
    provide: (name, value) => {
      provided.set(name, value)
      return () => {
        provided.delete(name)
      }
    },
    get: (name) => (name === 'dshHomePath' ? () => home : services[name]),
  }
  return {
    ctx,
    routes,
    events,
    logs,
    provided,
    disposeAll: () => {
      for (const dispose of disposers.splice(0)) dispose()
    },
  }
}

const REPORT_PAGE_ID = 'p_0123456789abcdef'

async function reportPage(
  test: Harness,
  report: Partial<PageReport> = {},
  headers: Record<string, string> = {},
): Promise<PageReportResponse> {
  const route = test.routes.find(({ path }) => path === '/dnotify/pages/report')
  if (route === undefined) throw new Error('page report route not registered')
  const response = new FakeResponse()
  await route.handler(
    fakeRequest({
      url: route.path,
      method: 'POST',
      headers: {
        host: 'localhost',
        'x-ddn-client': '1',
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({
        pageId: REPORT_PAGE_ID,
        seq: 1,
        focused: true,
        visibility: 'visible',
        sessionId: 'session-a',
        path: '/',
        runtime: 'web',
        ...report,
      } satisfies PageReport),
    }),
    response.asResponse(),
    { id: 'owner-peer', principal: { kind: 'owner' } },
  )
  expect(response.statusCode).toBe(200)
  return JSON.parse(response.body) as PageReportResponse
}

async function statusOf(test: Harness): Promise<StatusSnapshot> {
  const route = test.routes.find(({ path }) => path === '/dnotify/status')
  if (route === undefined) throw new Error('status route not registered')
  const response = new FakeResponse()
  await route.handler(
    fakeRequest({ url: route.path, headers: { host: 'localhost' } }),
    response.asResponse(),
    { id: 'owner-peer', principal: { kind: 'owner' } },
  )
  expect(response.statusCode).toBe(200)
  return JSON.parse(response.body) as StatusSnapshot
}

const NATIVE_INTENT = {
  kind: 'turn-end',
  target: { kind: 'none' },
  title: 'Fake notification',
  body: '',
} as const

const homes: string[] = []

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ddn-plugin-'))
  homes.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(homes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('parseConfig', () => {
  it('applies defaults and accepts explicit values', () => {
    expect(parseConfig(undefined)).toMatchObject({
      browser: true,
      silence: 'session',
      native: true,
      debug: false,
    })
    expect(parseConfig({ silence: 'tab', native: false })).toMatchObject({
      browser: true,
      silence: 'tab',
      native: false,
      debug: false,
    })
  })

  it('rejects unknown keys and invalid values with the key name', () => {
    expect(() => parseConfig({ silense: 'tab' })).toThrow(/silense/)
    expect(() => parseConfig({ silence: 'sometimes' })).toThrow(/silence/)
    expect(() => parseConfig({ native: 'yes' })).toThrow(/native/)
  })

  it('accepts a v2 profile patch without enabling v2 behavior', () => {
    const config = parseConfig({
      enabled: true,
      debug: false,
      types: [{ kind: 'task', enabled: true, silence: 'session' }],
      ledEnabled: true,
      ledBuzzer: true,
      ledBrightness: 75,
      apiEnabled: false,
      ledPort: 'COM5',
      ledBaud: 115200,
      ledAttention: true,
    })
    expect(config).toMatchObject({ browser: true, silence: 'session', native: true, debug: false })
    expect(config.api).toBe(false)
    expect(config.kindSettings.map((item) => item.kind)).toEqual(NOTIFICATION_KINDS)
  })
})

describe('asHostContext', () => {
  it('requires webServer and effect', () => {
    expect(() => asHostContext({})).toThrow(/webServer/)
    expect(() =>
      asHostContext({ webServer: { register: () => () => undefined, getOrigin: () => '' } }),
    ).toThrow(/effect/)
  })

  it('falls back to a no-op logger instead of aborting the load', () => {
    const ctx = asHostContext({
      webServer: { register: () => () => undefined, getOrigin: () => 'http://127.0.0.1:1' },
      effect: () => () => undefined,
      on: () => () => undefined,
      get: () => undefined,
    })
    expect(() => ctx.logger.info({}, 'x')).not.toThrow()
  })
})

describe('plugin load', () => {
  it('registers every implemented exact route plus the deny fallback and logs plugin.started', async () => {
    const dir = await home()
    const test = harness(dir)
    await apply(test.ctx, { silence: 'tab' })
    const exact = test.routes.filter((route) => route.kind === 'exact')
    expect(exact.map((route) => route.path).sort()).toEqual([
      '/dnotify/ack',
      '/dnotify/activate',
      '/dnotify/chatgpt-relogin-report',
      '/dnotify/click',
      '/dnotify/events',
      '/dnotify/firefox-pref',
      '/dnotify/pages/report',
      '/dnotify/raise',
      '/dnotify/startup-report',
      '/dnotify/status',
      '/dnotify/sw.js',
      '/dnotify/uninstall-windows',
    ])
    expect(test.routes.some((route) => route.kind === 'prefix' && route.auth === 'deny')).toBe(true)
    expect(test.logs).toContain('plugin.started')
    test.disposeAll()
  })

  it('registers ordinary notification observers independently of active integrations', async () => {
    const test = harness(await home())
    await apply(test.ctx, { activeIntegrations: false })
    expect(test.events).toEqual(
      expect.arrayContaining([
        'workflow/start',
        'workflow/agent-end',
        'workflow/end',
        'session/event',
        'tools/result',
        'credentials/record-updated',
        'credentials/reference-updated',
      ]),
    )
    expect(test.events.filter((event) => event === 'tools/execute')).toHaveLength(2)
    test.disposeAll()
    expect(test.events).toEqual([])
  })

  it('registers the desktopNotify service and withdraws it on dispose', async () => {
    const dir = await home()
    const test = harness(dir)
    await apply(test.ctx, {})
    const api = test.provided.get('desktopNotify') as
      | { readonly apiVersion: string; readonly push: unknown }
      | undefined
    expect(api?.apiVersion).toBe(NOTIFY_API_VERSION)
    expect(typeof api?.push).toBe('function')
    test.disposeAll()
    expect(test.provided.has('desktopNotify')).toBe(false)
    await apply(test.ctx, {})
    expect(test.provided.has('desktopNotify')).toBe(true)
    test.disposeAll()
    expect(test.provided.has('desktopNotify')).toBe(false)
  })

  it('fails the load on invalid configuration before registering anything', async () => {
    const dir = await home()
    const test = harness(dir)
    await expect(apply(test.ctx, { silence: 'nope' })).rejects.toThrow(/silence/)
    expect(test.routes).toHaveLength(0)
  })

  it('refuses to stay loaded when the host version is known incompatible', async () => {
    const dir = await home()
    const test = harness(dir, { dshVersion: '0.2.2-rc.1' })
    await expect(apply(test.ctx, {})).rejects.toThrow(/self-check failed: dsh-version/)
    expect(test.provided.has('desktopNotify')).toBe(false)
    expect(test.routes).toHaveLength(0)
    test.disposeAll()
  })

  it('wires a verifiable token service and disposes the composition', async () => {
    const dir = await home()
    const test = harness(dir)
    const composition = await compose(test.ctx, parseConfig({}))
    const raw = composition.token.issue({ kind: 'session', sessionId: 'session-a' })
    const verified = composition.token.verify(raw)
    expect(verified.ok).toBe(true)
    if (verified.ok) expect(verified.target).toEqual({ kind: 'session', sessionId: 'session-a' })
    expect(composition.hub.size).toBe(0)
    await composition.dispose()
    test.disposeAll()
  })
})

describe('composition', () => {
  it('hands a desktop click across a real host teardown, changed port, SSE attachment and acknowledged navigation', async () => {
    const dir = await home()
    const directory = join(dir, 'state', 'dsh-desktop-notify', 'desktop-clicks')
    const services = { profileContext: { name: 'desktop' } }
    const show = vi.fn<NotificationBackend['show']>().mockResolvedValue({ ok: true })
    const unregisterDesktop = vi.fn(async () => true)
    vi.mocked(selectBackend).mockReturnValue({
      kind: 'win32-toast',
      probe: async () => true,
      prepareDesktop: async () => true,
      unregisterDesktop,
      show,
      dispose: async () => undefined,
    })
    const test = harness(dir, services)
    const original = await compose(test.ctx, parseConfig({}))
    const target = { kind: 'session', sessionId: 'session-b' } as const
    try {
      await original.notifier.notify({ ...NATIVE_INTENT, target })
    } finally {
      await original.dispose()
      test.disposeAll()
    }
    expect(unregisterDesktop).not.toHaveBeenCalled()
    const ticket = show.mock.calls[0]?.[0].desktopTicket
    expect(ticket).toMatch(/^[0-9a-f]{64}$/)
    await rename(join(directory, `${ticket}.ticket`), join(directory, `${ticket}.pending`))
    const next = harness(dir, services, 'http://127.0.0.1:2843')
    const restarted = await compose(next.ctx, parseConfig({}))
    const peer = { id: 'owner-peer', principal: { kind: 'owner' } } as const
    const headers = { host: 'localhost', 'x-ddn-client': '1', 'content-type': 'application/json' }
    try {
      const events = next.routes.find((r) => r.path === '/dnotify/events')
      const ack = next.routes.find((r) => r.path === '/dnotify/ack')
      if (!events || !ack) throw new Error('Missing notification route')
      const stream = new FakeResponse()
      await events.handler(
        fakeRequest({ url: `${events.path}?pageId=${REPORT_PAGE_ID}`, headers }),
        stream.asResponse(),
        peer,
      )
      expect(stream.body).not.toContain('event: navigate')
      await reportPage(next, { runtime: 'desktop' })
      await vi.waitFor(() => expect(stream.body).toContain('event: navigate'))
      const command = JSON.parse(/event: navigate\ndata: ([^\n]+)/.exec(stream.body)?.[1] ?? '{}')
      expect(command.target).toEqual(target)
      expect(command.deepLink).toContain(':2843/')
      expect(stream.body).not.toContain(ticket)
      const body = JSON.stringify({
        clickId: command.clickId,
        deliveryId: command.deliveryId,
        entry: 'desktop',
        targetKind: 'session',
        result: 'navigated',
      })
      for (const h of [{ ...headers, 'x-forwarded-for': '192.0.2.1' }, headers, headers]) {
        const response = new FakeResponse()
        await ack.handler(
          fakeRequest({ url: ack.path, method: 'POST', headers: h, body }),
          response.asResponse(),
          peer,
        )
        if ('x-forwarded-for' in h) expect((await statusOf(next)).recentClicks).toHaveLength(0)
      }
      expect((await statusOf(next)).recentClicks).toMatchObject([
        { entry: 'desktop', result: 'navigated', pageId: REPORT_PAGE_ID },
      ])
      await vi.waitFor(async () => expect(await readdir(directory)).toEqual([]))
      expect(show).toHaveBeenCalledTimes(1)
    } finally {
      await restarted.dispose()
      next.disposeAll()
    }
  })

  it('reports incomplete removal if the desktop inbox cannot be cleared', async () => {
    vi.mocked(selectBackend).mockReturnValue({
      kind: 'win32-toast',
      probe: async () => true,
      prepareDesktop: async () => true,
      unregisterDesktop: async () => true,
      show: async () => ({ ok: true }),
      dispose: async () => undefined,
    })
    const test = harness(await home(), { profileContext: { name: 'desktop' } })
    const composition = await compose(test.ctx, parseConfig({}))
    const clear = vi.spyOn(DesktopInbox.prototype, 'clear').mockRejectedValueOnce(new Error('busy'))
    try {
      const route = test.routes.find((r) => r.path === '/dnotify/uninstall-windows')
      if (!route) throw new Error('Missing uninstall route')
      const response = new FakeResponse()
      await route.handler(
        fakeRequest({
          url: route.path,
          method: 'POST',
          headers: { host: 'localhost', 'content-type': 'application/json', 'x-ddn-client': '1' },
          body: '{"confirm":true}',
        }),
        response.asResponse(),
        { id: 'owner', principal: { kind: 'owner' } },
      )
      expect(clear).toHaveBeenCalledTimes(1)
      expect(JSON.parse(response.body)).toEqual({ removed: false })
    } finally {
      clear.mockRestore()
      await composition.dispose()
      test.disposeAll()
    }
  })

  it('uses the live focus gate default for report acknowledgements and focused delivery', async () => {
    const { probe, show } = mockNativeBackend()
    const test = harness(await home())
    let enabled = true
    const composition = await compose(
      test.ctx,
      parseConfig({ defaultFocusGateEnabled: { get: () => enabled } }),
    )
    try {
      const events = test.routes.find(({ path }) => path === '/dnotify/events')
      if (events === undefined) throw new Error('events route not registered')
      const stream = new FakeResponse()
      await events.handler(
        fakeRequest({
          url: `${events.path}?pageId=${REPORT_PAGE_ID}`,
          headers: { host: 'localhost', 'x-ddn-client': '1' },
        }),
        stream.asResponse(),
        { id: 'owner-peer', principal: { kind: 'owner' } },
      )
      expect(stream.statusCode).toBe(200)
      expect(stream.body).toContain('event: hello')

      const ack = (defaultFocusGateEnabled: boolean) => ({
        accepted: true,
        diagnostics: { access: 'local', native: 'unchecked', defaultFocusGateEnabled },
      })
      const deliver = () =>
        composition.notifier.notify({
          kind: 'turn-end',
          target: { kind: 'session', sessionId: 'session-a' },
          title: 'Fake notification',
          body: '',
        })
      const silenced = { lane: 'silent', delivered: false, reason: 'watching-session' }
      const delivered = { lane: 'browser', delivered: true }

      expect(await reportPage(test)).toEqual(ack(true))
      expect(await deliver()).toEqual(silenced)
      enabled = false
      expect(await deliver()).toEqual(delivered)
      expect(await reportPage(test)).toEqual({ accepted: false, reason: 'stale' })

      expect(await reportPage(test, { seq: 2, focusGateEnabled: true })).toEqual(ack(false))
      expect(await deliver()).toEqual(silenced)
      expect(await reportPage(test, { seq: 3, focusGateEnabled: false })).toEqual(ack(false))
      enabled = true
      expect(await deliver()).toEqual(delivered)

      expect(await reportPage(test, { seq: 4 })).toEqual(ack(true))
      expect(await deliver()).toEqual(silenced)
      enabled = false
      expect(await deliver()).toEqual(delivered)
      expect(stream.body.match(/^event: deliver$/gm)).toHaveLength(3)
      expect(probe).not.toHaveBeenCalled()
      expect(show).not.toHaveBeenCalled()
    } finally {
      await composition.dispose()
      test.disposeAll()
    }
  })

  it.each([
    { guard: 'advertised entry', advertised: 'https://dsh.example.test/' },
    { guard: 'listener', advertised: 'http://localhost', bind: 'http://0.0.0.0:1' },
    {
      guard: 'remote authority capability',
      advertised: 'http://localhost',
      connection: { allowsRemoteAuthorities: true },
    },
  ])(
    'blocks host-native fallback for a remote-capable $guard before any page opens',
    async (entry) => {
      const { probe, show } = mockNativeBackend()
      const test = harness(
        await home(),
        { webStartup: { publicUrl: entry.advertised }, connection: entry.connection },
        entry.bind,
      )
      const composition = await compose(test.ctx, parseConfig({ browser: false }))
      try {
        expect(await statusOf(test)).toMatchObject({ pages: [], nativeFallbackBlocked: true })
        expect(composition.api.notify({ title: 'No local destination' })).toMatchObject({
          queued: false,
          reason: 'dropped',
        })
        expect(await reportPage(test)).toEqual({
          accepted: true,
          diagnostics: { access: 'local', native: 'blocked', defaultFocusGateEnabled: true },
        })
        expect(composition.registry.remoteObserved).toBe(false)
        expect(probe).not.toHaveBeenCalled()
        expect(show).not.toHaveBeenCalled()
      } finally {
        await composition.dispose()
        test.disposeAll()
      }
    },
  )

  it('rechecks the live remote authority capability after an in-flight native probe', async () => {
    const { probe, show } = mockNativeBackend()
    const settled = Promise.withResolvers<boolean>()
    probe.mockReturnValueOnce(settled.promise)
    const connection = { allowsRemoteAuthorities: false }
    const test = harness(await home(), { connection })
    const composition = await compose(test.ctx, parseConfig({ browser: false }))
    try {
      const delivery = composition.notifier.notify(NATIVE_INTENT)
      expect(probe).toHaveBeenCalledTimes(1)
      connection.allowsRemoteAuthorities = true
      settled.resolve(true)
      expect(await delivery).toMatchObject({ delivered: false, reason: 'remote-native-blocked' })
      expect(await statusOf(test)).toMatchObject({ nativeFallbackBlocked: true })
      expect((await reportPage(test)).diagnostics).toMatchObject({
        access: 'local',
        native: 'blocked',
      })
      expect(show).not.toHaveBeenCalled()
    } finally {
      settled.resolve(false)
      await composition.dispose()
      test.disposeAll()
    }
  })

  it('blocks fallback for a local page after remote access without relabeling the page', async () => {
    const { probe } = mockNativeBackend()
    const test = harness(await home())
    const composition = await compose(test.ctx, parseConfig({}))
    try {
      expect(await reportPage(test, { runtime: 'desktop' })).toEqual({
        accepted: true,
        diagnostics: { access: 'local', native: 'unchecked', defaultFocusGateEnabled: true },
      })
      // A stale forwarded report is observed without changing the registered access of the page.
      const forwarded = { 'x-forwarded-for': '192.0.2.9' }
      expect(await reportPage(test, {}, forwarded)).toEqual({ accepted: false, reason: 'stale' })
      expect(await reportPage(test, { seq: 2, runtime: 'desktop' })).toEqual({
        accepted: true,
        diagnostics: { access: 'local', native: 'blocked', defaultFocusGateEnabled: true },
      })
      expect(await reportPage(test, { pageId: 'p_fedcba9876543210' }, forwarded)).toEqual({
        accepted: true,
        diagnostics: { access: 'remote', native: 'blocked', defaultFocusGateEnabled: true },
      })
      expect(probe).not.toHaveBeenCalled()
    } finally {
      await composition.dispose()
      test.disposeAll()
    }
  })

  it('reports native unavailable when there is no backend', async () => {
    const test = harness(await home())
    const composition = await compose(test.ctx, parseConfig({}))
    try {
      expect(await reportPage(test)).toEqual({
        accepted: true,
        diagnostics: { access: 'local', native: 'unavailable', defaultFocusGateEnabled: true },
      })
    } finally {
      await composition.dispose()
      test.disposeAll()
    }
  })

  it.each([
    { available: true, native: 'ready' },
    { available: false, native: 'unavailable' },
  ])(
    'reports cached native $native only after the delivery probe settles',
    async ({ available, native }) => {
      const { probe, show } = mockNativeBackend()
      const result = Promise.withResolvers<boolean>()
      probe.mockReturnValueOnce(result.promise)
      const test = harness(await home())
      const composition = await compose(test.ctx, parseConfig({ browser: false }))
      try {
        expect(await reportPage(test)).toEqual({
          accepted: true,
          diagnostics: { access: 'local', native: 'unchecked', defaultFocusGateEnabled: true },
        })
        expect(probe).not.toHaveBeenCalled()
        const delivery = composition.notifier.notify(NATIVE_INTENT)
        expect(await reportPage(test, { seq: 2 })).toEqual({
          accepted: true,
          diagnostics: { access: 'local', native: 'unchecked', defaultFocusGateEnabled: true },
        })
        expect(probe).toHaveBeenCalledTimes(1)
        expect(show).not.toHaveBeenCalled()
        result.resolve(available)
        expect(await delivery).toMatchObject({ lane: 'native', delivered: available })
        expect(await reportPage(test, { seq: 3 })).toEqual({
          accepted: true,
          diagnostics: { access: 'local', native, defaultFocusGateEnabled: true },
        })
        expect(probe).toHaveBeenCalledTimes(1)
        expect(show).toHaveBeenCalledTimes(available ? 1 : 0)
      } finally {
        result.resolve(false)
        await composition.dispose()
        test.disposeAll()
      }
    },
  )

  it('reports a successful Windows show even when its availability probe was inconclusive', async () => {
    const { probe, show } = mockNativeBackend('win32-toast', 'probe-failed')
    probe.mockResolvedValueOnce(false)
    const test = harness(await home())
    const composition = await compose(test.ctx, parseConfig({ browser: false }))
    try {
      expect((await reportPage(test)).diagnostics?.native).toBe('unchecked')
      expect((await statusOf(test)).native.available).toBe(false)
      expect(probe).not.toHaveBeenCalled()
      expect(await composition.notifier.notify(NATIVE_INTENT)).toEqual({
        lane: 'native',
        delivered: true,
      })
      expect((await reportPage(test, { seq: 2 })).diagnostics?.native).toBe('ready')
      expect((await statusOf(test)).native).toMatchObject({ available: true, reason: null })
      expect(probe).toHaveBeenCalledTimes(1)
      expect(show).toHaveBeenCalledTimes(1)
    } finally {
      await composition.dispose()
      test.disposeAll()
    }
  })

  it('reflects a later backend-wide show failure even after a successful cached probe', async () => {
    const { probe, show } = mockNativeBackend()
    show
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, reason: 'bus-unavailable' })
    const test = harness(await home())
    const composition = await compose(test.ctx, parseConfig({ browser: false }))
    try {
      expect((await composition.notifier.notify(NATIVE_INTENT)).delivered).toBe(true)
      expect((await reportPage(test)).diagnostics?.native).toBe('ready')
      expect((await composition.notifier.notify(NATIVE_INTENT)).delivered).toBe(false)
      expect((await reportPage(test, { seq: 2 })).diagnostics?.native).toBe('unavailable')
      expect((await statusOf(test)).native).toMatchObject({
        available: false,
        reason: 'bus-unavailable',
      })
      expect((await composition.notifier.notify(NATIVE_INTENT)).delivered).toBe(true)
      expect((await reportPage(test, { seq: 3 })).diagnostics?.native).toBe('ready')
      expect(probe).toHaveBeenCalledTimes(1)
      expect(show).toHaveBeenCalledTimes(3)
    } finally {
      await composition.dispose()
      test.disposeAll()
    }
  })

  it('writes the token key under the harness home', async () => {
    const dir = await home()
    const test = harness(dir)
    const composition = await compose(test.ctx, parseConfig({}))
    const { readdir } = await import('node:fs/promises')
    expect(await readdir(join(dir, 'state', 'dsh-desktop-notify'))).toEqual(['token.key'])
    await composition.dispose()
    test.disposeAll()
  })
})
