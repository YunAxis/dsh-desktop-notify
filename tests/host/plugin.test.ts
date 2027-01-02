// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { mkdtemp, realpath, rename, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { compose } from '../../src/host/composition.ts'
import { parseConfig } from '../../src/host/config.ts'
import { asHostContext, type HostContext, type WebRouteLike } from '../../src/host/dsh.ts'
import type { NotificationBackend } from '../../src/host/native/backend.ts'
import { selectBackend } from '../../src/host/native/select.ts'
import { apply } from '../../src/host/plugin.ts'
import { createWindowRaiser } from '../../src/host/window-raise.ts'
import { NOTIFY_API_VERSION } from '../../src/shared/api.ts'
import type { PageReport, PageReportResponse, StatusSnapshot } from '../../src/shared/contract.ts'
import { NOTIFICATION_KINDS } from '../../src/shared/kinds.ts'
import { FakeResponse, fakeRequest } from './fake-http.ts'

vi.mock('../../src/host/window-raise.ts', () => ({ createWindowRaiser: vi.fn() }))
vi.mock('../../src/host/native/select.ts', () => ({ selectBackend: vi.fn() }))

beforeEach(() => {
  vi.mocked(createWindowRaiser).mockReturnValue({
    raise: vi.fn(async () => ({ ok: true as const })),
  })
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
    const test = harness(dir, { profileContext: { name: 'web', runtimeVersion: '0.4.0-rc.2' } })
    await apply(test.ctx, { silence: 'tab' })
    expect((await statusOf(test)).dsh).toBe('0.4.0-rc.2')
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
        'mcp-manager/status',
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

  it.each([
    { dshVersion: '0.2.2-rc.1' },
    { profileContext: { name: 'web', runtimeVersion: '0.5.1-rc.1' } },
  ])('refuses to load an incompatible host %j', async (services) => {
    const test = harness(await home(), services)
    await expect(apply(test.ctx, {})).rejects.toThrow(/self-check failed: dsh-version/)
    expect(test.provided.has('desktopNotify')).toBe(false)
    expect(test.routes).toHaveLength(0)
    test.disposeAll()
  })

  it('continues route rollback if one disposer throws and preserves the original error', async () => {
    const test = harness(await home())
    const register = test.ctx.webServer.register
    vi.spyOn(test.ctx.webServer, 'register').mockImplementation((route) => {
      if (test.routes.length === 3) throw new Error('cannot mount')
      const release = register(route)
      const broken = test.routes.length === 2
      return () => {
        release()
        if (broken) throw new Error('cannot unmount')
      }
    })
    await expect(apply(test.ctx, {})).rejects.toThrow('cannot mount')
    expect(test.routes).toHaveLength(0)
    test.disposeAll()
  })

  it('rolls back partial observers, routes and native resources on startup failure', async () => {
    const test = harness(await home())
    const dispose = vi.fn(async () => undefined)
    vi.mocked(selectBackend).mockReturnValue({
      kind: 'linux-dbus',
      probe: async () => true,
      show: async () => ({ ok: true }),
      dispose,
    })
    const register = test.ctx.on
    vi.spyOn(test.ctx, 'on').mockImplementation((event, listener, options) => {
      if (String(event) === 'workflow/agent-end') throw new Error('observer failed')
      return register(event, listener, options)
    })
    await expect(apply(test.ctx, {})).rejects.toThrow('observer failed')
    expect(test.events).toEqual([])
    expect(test.routes).toEqual([])
    expect(test.provided.size).toBe(0)
    expect(test.logs).not.toContain('plugin.started')
    expect(dispose).toHaveBeenCalledOnce()
    test.disposeAll()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('does not publish services or routes after unload during asynchronous startup', async () => {
    const test = harness(await home())
    const starting = apply(test.ctx, {})
    test.disposeAll()
    await starting.catch(() => undefined)
    expect(test.provided.size).toBe(0)
    expect(test.logs).not.toContain('plugin.started')
    expect(test.routes).toEqual([])
    expect(test.events).toEqual([])
  })

  it('closes admission synchronously and shares one ordered cleanup even when a hook fails', async () => {
    const test = harness(await home())
    const clearing = Promise.withResolvers<boolean>()
    const clearHistory = vi.fn(() => clearing.promise)
    const dispose = vi.fn(async () => undefined)
    vi.mocked(selectBackend).mockReturnValue({
      kind: 'win32-toast',
      probe: async () => true,
      show: async () => ({ ok: true }),
      clearHistory,
      dispose,
    })
    const app = await compose(test.ctx, parseConfig({}))
    const first = app.dispose()
    const second = app.dispose()
    expect(test.events).toEqual([])
    expect(test.routes).toEqual([])
    expect(second).toBe(first)
    expect(app.notifier.enqueue(NATIVE_INTENT).reason).toBe('unloaded')
    expect(dispose).not.toHaveBeenCalled()
    clearing.reject(new Error('clear failed'))
    await second
    expect(clearHistory).toHaveBeenCalledOnce()
    expect(dispose).toHaveBeenCalledOnce()
    test.disposeAll()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it.each([
    ['win32-toast', 'pending', 'button'],
    ['win32-toast', 'ready', 'button'],
    ['win32-toast', 'failed', 'window'],
    ['linux-dbus', 'ready', 'action'],
    ['linux-dbus', 'unsupported', 'display'],
    ['macos-osascript', 'unsupported', 'display'],
  ] as const)(
    'only announces %s click evidence %s to the local renderer',
    async (kind, click, expected) => {
      const test = harness(await home(), { profileContext: { name: 'desktop' } })
      const probe = vi.fn(async () => true)
      vi.mocked(selectBackend).mockReturnValue({
        kind,
        probe,
        clickStatus: () => click,
        launchStatus: () => 'available',
        show: async () => ({ ok: true }),
        dispose: async () => undefined,
      })
      const app = await compose(test.ctx, parseConfig({ browser: false }))
      try {
        const report = await reportPage(test, { runtime: 'desktop' })
        expect(report).toHaveProperty('hostBrowserDisabled', true)
        const initial = report.diagnostics
        if (expected === 'button' || expected === 'display')
          expect(initial).toMatchObject({ native: 'unchecked', desktopClick: expected })
        else expect(initial).not.toHaveProperty('desktopClick')
        expect(probe).not.toHaveBeenCalled()
        await app.notifier.notify(NATIVE_INTENT)
        expect((await reportPage(test, { seq: 2, runtime: 'desktop' })).diagnostics).toHaveProperty(
          'desktopClick',
          expected,
        )
        expect((await reportPage(test, { seq: 3 })).diagnostics).not.toHaveProperty('desktopClick')
        expect(
          (await reportPage(test, { seq: 4, runtime: 'desktop' }, { forwarded: 'for=example' }))
            .diagnostics,
        ).not.toHaveProperty('desktopClick')
        expect(probe).toHaveBeenCalledOnce()
      } finally {
        await app.dispose()
      }
    },
  )

  it('routes a one-use Windows action through a local renderer that registers after wake', async () => {
    const test = harness(await home(), { profileContext: { name: 'desktop' } })
    const { show } = mockNativeBackend('win32-toast')
    show.mockResolvedValueOnce({ ok: true, actionAttached: true })
    const raised = Promise.withResolvers<void>()
    const raise = vi.fn(async () => {
      raised.resolve()
      return { ok: true as const }
    })
    vi.mocked(createWindowRaiser).mockReturnValue({ raise })
    const app = await compose(test.ctx, parseConfig({ browser: false }))
    try {
      const target = { kind: 'session', sessionId: 'precise-session' } as const
      await app.notifier.notify({ ...NATIVE_INTENT, target })
      const launch = show.mock.calls[0]?.[0]?.activationUrl ?? ''
      expect(launch).toMatch(
        /^dsh-notify:http:\/\/127\.0\.0\.1:1\/dnotify\/activate\?t=ddnw1\.[a-f0-9]{32}$/,
      )
      expect(launch).not.toContain('precise-session')
      const route = test.routes.find(({ path }) => path === '/dnotify/activate')
      if (route === undefined) throw new Error('missing activation route')
      const callback = async (uri: string) => {
        const response = new FakeResponse()
        const url = new URL(uri.slice('dsh-notify:'.length))
        await route.handler(
          fakeRequest({
            url: url.pathname + url.search,
            method: 'POST',
            headers: { host: url.host },
          }),
          response.asResponse(),
        )
        return response
      }
      expect((await callback(launch.replace(/\.[a-f0-9]{32}$/, '.bad'))).statusCode).toBe(403)
      // The second toast was displayed without a button. Its unused ticket
      // must be retired without revoking the first toast's working action.
      await app.notifier.notify({ ...NATIVE_INTENT, target })
      const omitted = show.mock.calls[1]?.[0]?.activationUrl ?? ''
      expect(omitted).toContain('ddnw1.')
      expect((await callback(omitted)).statusCode).toBe(403)
      expect(raise).not.toHaveBeenCalled()
      const clicked = callback(launch)
      await Promise.race([
        raised.promise,
        clicked.then((response) => {
          throw new Error(`Activation returned ${response.statusCode} before wake`)
        }),
      ])
      const events = test.routes.find(({ path }) => path === '/dnotify/events')
      if (events === undefined) throw new Error('missing events route')
      const stream = new FakeResponse()
      await events.handler(
        fakeRequest({
          url: `${events.path}?pageId=${REPORT_PAGE_ID}`,
          headers: { host: 'localhost', 'x-ddn-client': '1' },
        }),
        stream.asResponse(),
        { id: 'owner', principal: { kind: 'owner' } },
      )
      await reportPage(test, { runtime: 'desktop', browserEnabled: false, permission: 'denied' })
      expect(JSON.parse((await clicked).body)).toMatchObject({
        delivered: true,
        pageId: REPORT_PAGE_ID,
      })
      expect(stream.body).toContain('event: navigate')
      expect(stream.body).toContain(JSON.stringify(target))
      expect((await statusOf(test)).recentClicks.at(-1)).toMatchObject({
        result: 'dispatched',
        pageId: REPORT_PAGE_ID,
      })
      expect((await callback(launch)).statusCode).toBe(409)
      expect(raise).toHaveBeenCalledOnce()
      expect(test.logs.join(' ')).not.toContain('ddnw1')
    } finally {
      await app.dispose()
    }
  })

  it('lets a newer notification center click supersede a legacy action still raising the window', async () => {
    const root = await realpath(await home())
    const test = harness(root, { profileContext: { name: 'desktop' } })
    const paused = Promise.withResolvers<{ ok: true }>()
    const firstDispatch = Promise.withResolvers<void>()
    const raise = vi
      .fn()
      .mockImplementationOnce(() => paused.promise)
      .mockImplementation(async () => {
        firstDispatch.resolve()
        return { ok: true }
      })
    vi.mocked(createWindowRaiser).mockReturnValue({ raise })
    const show = vi.fn<NotificationBackend['show']>().mockResolvedValue({ ok: true })
    vi.mocked(selectBackend).mockReturnValue({
      kind: 'win32-toast',
      prepareDesktop: async () => true,
      probe: async () => true,
      show,
      dispose: async () => undefined,
    })
    const app = await compose(test.ctx, parseConfig({ browser: false }))
    try {
      const events = test.routes.find(({ path }) => path === '/dnotify/events')
      if (!events) throw new Error('missing event route')
      const stream = new FakeResponse()
      await events.handler(
        fakeRequest({
          url: `${events.path}?pageId=${REPORT_PAGE_ID}&seq=1&bindReports=1`,
          headers: { host: 'localhost', 'x-ddn-client': '1' },
        }),
        stream.asResponse(),
        { id: 'owner-peer', principal: { kind: 'owner' } },
      )
      await reportPage(test, { runtime: 'desktop', streamSeq: 1, focused: false })
      const target = { kind: 'session', sessionId: 'new-session' } as const
      await app.notifier.notify({ ...NATIVE_INTENT, target })
      const ticket = show.mock.calls[0]?.[0]?.desktopTicket
      expect(ticket).toMatch(/^[0-9a-f]{64}$/)
      const legacy = app.activator.activate(
        { kind: 'session', sessionId: 'old-session' },
        'protocol',
      )
      expect(raise).toHaveBeenCalledTimes(1)
      const file = join(root, 'state', 'dsh-desktop-notify', 'desktop-clicks', String(ticket))
      // The COM callback timestamps the click before publishing, not at issuance.
      const clicked = new Date(Date.now() + 100)
      await utimes(`${file}.ticket`, clicked, clicked)
      await rename(`${file}.ticket`, `${file}.pending`)
      await reportPage(test, { runtime: 'desktop', seq: 2, streamSeq: 1, focused: false })
      await firstDispatch.promise
      paused.resolve({ ok: true })
      await legacy
      expect(stream.body).toContain('new-session')
      expect(stream.body).not.toContain('old-session')
    } finally {
      paused.resolve({ ok: true })
      await app.dispose()
    }
  })

  it('revokes in-flight writes and retained handlers as soon as the mount stops', async () => {
    const test = harness(await home())
    const unregister = vi.fn(async () => true)
    vi.mocked(selectBackend).mockReturnValue({
      kind: 'win32-toast',
      probe: async () => true,
      show: async () => ({ ok: true }),
      dispose: async () => undefined,
      unregister,
    })
    const app = await compose(test.ctx, parseConfig({}))
    const handler = test.routes.find(({ path }) => path === '/dnotify/uninstall-windows')?.handler
    if (!handler) throw new Error('missing uninstall route')
    const submit = async () => {
      const response = new FakeResponse()
      await handler(
        fakeRequest({
          url: '/dnotify/uninstall-windows',
          method: 'POST',
          body: '{"confirm":true}',
          headers: { host: 'localhost', 'x-ddn-client': '1', 'content-type': 'application/json' },
        }),
        response.asResponse(),
        { id: 'owner', principal: { kind: 'owner' } },
      )
      return response.statusCode
    }
    const pending = submit()
    await app.dispose()
    expect(await pending).toBe(403)
    expect(await submit()).toBe(403)
    expect(unregister).not.toHaveBeenCalled()
  })

  it.each(['native-off', 'remote', 'listener-change'] as const)(
    'blocks a late Linux action after %s',
    async (gate) => {
      const connection = { allowsRemoteAuthorities: false }
      const test = harness(await home(), { profileContext: { name: 'desktop' }, connection })
      const { show } = mockNativeBackend()
      let native = true
      const raise = vi.fn(async () => ({ ok: false as const, reason: 'spawn-failed' as const }))
      vi.mocked(createWindowRaiser).mockReturnValue({ raise })
      const app = await compose(
        test.ctx,
        parseConfig({ browser: false, native: { get: () => native } }),
      )
      try {
        await app.notifier.notify({
          ...NATIVE_INTENT,
          target: { kind: 'session', sessionId: 'session-a' },
        })
        const issued = show.mock.calls[0]?.[0]?.activationUrl
        const click = vi.mocked(selectBackend).mock.calls[0]?.[0]?.onActivate
        if (!click || !issued) throw new Error('missing Linux action')
        if (gate === 'native-off') native = false
        else if (gate === 'listener-change')
          vi.spyOn(test.ctx.webServer, 'getOrigin').mockReturnValue('http://127.0.0.1:2')
        else connection.allowsRemoteAuthorities = true
        await click(issued)
        expect(raise).not.toHaveBeenCalled()
        expect((await statusOf(test)).recentClicks).toEqual([])
      } finally {
        await app.dispose()
      }
    },
  )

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
  it.each([
    ['web', 'web', 'win32-toast', true],
    ['desktop', 'web', 'win32-toast', false],
    ['web', 'desktop', 'win32-toast', false],
    ['desktop', 'desktop', 'win32-toast', false],
    ['web', 'web', 'linux-dbus', false],
  ] as const)(
    'limits the experiment to local Windows Web (profile %s, renderer %s, backend %s)',
    async (profile, runtime, kind, eligible) => {
      const test = harness(await home(), { profileContext: { name: profile } })
      const { show } = mockNativeBackend(kind)
      const app = await compose(
        test.ctx,
        parseConfig({ browser: false, experimentalNativeJump: true }),
      )
      try {
        const events = test.routes.find((route) => route.path === '/dnotify/events')
        if (!events) throw new Error('missing events')
        const stream = new FakeResponse()
        await events.handler(
          fakeRequest({
            url: `${events.path}?pageId=${REPORT_PAGE_ID}&seq=1&reportAfter=0&bindReports=1&nativeJump=chrome`,
            headers: { host: 'localhost', 'x-ddn-client': '1' },
          }),
          stream.asResponse(),
          { id: 'owner-peer', principal: { kind: 'owner' } },
        )
        const { diagnostics } = await reportPage(test, {
          runtime,
          streamSeq: 1,
          receiverId: 'r_0123456789abcdef0123456789abcdef',
          focused: false,
          visibility: 'hidden',
        })
        expect(diagnostics?.access).toBe('local')
        const result = await app.notifier.notify({
          ...NATIVE_INTENT,
          target: { kind: 'session', sessionId: 'session-b' },
        })
        expect(result).toMatchObject({ lane: 'native', delivered: true })
        const item = show.mock.calls[0]?.[0]
        expect(Boolean(item?.nativeJump)).toBe(eligible)
        if (profile === 'desktop') expect(item?.activationUrl).toMatch(/^dsh(?:-notify)?:/)
        if (eligible) {
          const job = item?.nativeJump?.begin()
          expect(stream.body).toContain('"step":"mark"')
          job?.finish(true)
          expect(stream.body).toContain('"step":"open"')
        } else expect(stream.body).not.toContain('event: native-jump')
      } finally {
        await app.dispose()
      }
    },
  )

  it('records one browser outcome with the original recipient and target, even after disconnect', async () => {
    const test = harness(await home())
    const app = await compose(test.ctx, parseConfig({}))
    const events = test.routes.find((route) => route.path === '/dnotify/events')
    const ack = test.routes.find((route) => route.path === '/dnotify/ack')
    const owner = { id: 'owner-peer', principal: { kind: 'owner' } }
    const headers = { host: 'localhost', 'x-ddn-client': '1' }
    try {
      if (!events || !ack) throw new Error('routes missing')
      const stream = new FakeResponse()
      await events.handler(
        fakeRequest({
          url: `${events.path}?pageId=${REPORT_PAGE_ID}&seq=1&bindReports=1`,
          headers,
        }),
        stream.asResponse(),
        owner,
      )
      expect(stream.body).toContain('"streamSeq":1')
      expect((await reportPage(test, { streamSeq: 1 })).accepted).toBe(true)
      await app.notifier.notify({
        ...NATIVE_INTENT,
        target: { kind: 'session', sessionId: 'session-b' },
      })
      const id = /"deliveryId":"(d_[0-9a-f]{16})"/.exec(stream.body)?.[1]
      expect(id).toBeDefined()
      stream.destroy()
      stream.emit('close')
      const post = async (entry: string, clickId: string) => {
        const res = new FakeResponse()
        await ack.handler(
          fakeRequest({
            url: ack.path,
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({
              deliveryId: id,
              clickId,
              entry,
              result: 'navigated',
              targetKind: 'url',
              detail: 'url',
            }),
          }),
          res.asResponse(),
          owner,
        )
        return res.statusCode
      }
      expect(await post('protocol', 'c_1111111111111111')).toBe(400)
      expect(await post('browser-sw', 'c_1111111111111111')).toBe(204)
      expect(await post('browser-page', 'c_2222222222222222')).toBe(204)
      const status = await statusOf(test)
      expect(status.recentClicks).toEqual([
        expect.objectContaining({
          clickId: 'c_1111111111111111',
          entry: 'browser-sw',
          targetKind: 'session',
          pageId: REPORT_PAGE_ID,
        }),
      ])
      expect(status.counters.clicks).toBe(1)
    } finally {
      await app.dispose()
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
          hostBrowserDisabled: true,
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

  it('cancels an admitted show if remote access starts while the platform prepares it', async () => {
    const { show } = mockNativeBackend('macos-osascript')
    const waiting = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    show.mockImplementationOnce(async (_item, refresh) => {
      waiting.resolve()
      await resume.promise
      return refresh?.() === null ? { ok: false, reason: 'delivery-withdrawn' } : { ok: true }
    })
    const test = harness(await home())
    const app = await compose(test.ctx, parseConfig({ browser: false }))
    try {
      const pending = app.notifier.notify(NATIVE_INTENT)
      await waiting.promise
      await reportPage(test, {}, { 'x-forwarded-proto': 'https' })
      resume.resolve()
      expect(await pending).toEqual({
        lane: 'native',
        delivered: false,
        reason: 'remote-native-blocked',
      })
      const status = await statusOf(test)
      expect(status.counters).toMatchObject({ deliveries: 0, native: 0, dropped: 1 })
      expect(status.native.available).toBe(true)
    } finally {
      resume.resolve()
      await app.dispose()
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
          hostBrowserDisabled: true,
          diagnostics: { access: 'local', native: 'unchecked', defaultFocusGateEnabled: true },
        })
        expect(probe).not.toHaveBeenCalled()
        const delivery = composition.notifier.notify(NATIVE_INTENT)
        expect(await reportPage(test, { seq: 2 })).toEqual({
          accepted: true,
          hostBrowserDisabled: true,
          diagnostics: { access: 'local', native: 'unchecked', defaultFocusGateEnabled: true },
        })
        expect(probe).toHaveBeenCalledTimes(1)
        expect(show).not.toHaveBeenCalled()
        result.resolve(available)
        expect(await delivery).toMatchObject({ lane: 'native', delivered: available })
        expect(await reportPage(test, { seq: 3 })).toEqual({
          accepted: true,
          hostBrowserDisabled: true,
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
