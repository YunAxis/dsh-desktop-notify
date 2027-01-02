// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { createServer, type IncomingMessage, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostContext, LoggerLike, PeerScope, WebRouteLike } from '../../src/host/dsh.ts'
import { IssuedDeliveries } from '../../src/host/issued-deliveries.ts'
import { PageRegistry } from '../../src/host/page-registry.ts'
import { createRateLimiter } from '../../src/host/rate-limit.ts'
import { createAckHandler } from '../../src/host/routes/ack.ts'
import { createChatGptReloginReportHandler } from '../../src/host/routes/chatgpt-relogin-report.ts'
import { createEventsHandler } from '../../src/host/routes/events.ts'
import { type RouteHandlers, registerRoutes } from '../../src/host/routes/index.ts'
import { createPageReportHandler } from '../../src/host/routes/pages.ts'
import { createRaiseHandler } from '../../src/host/routes/raise.ts'
import { createStatusHandler } from '../../src/host/routes/status.ts'
import { createSwHandler } from '../../src/host/routes/sw.ts'
import { createUninstallWindowsHandler } from '../../src/host/routes/uninstall.ts'
import { SseHub } from '../../src/host/sse-channel.ts'
import { ROUTE_PREFIX, ROUTES, type StatusSnapshot } from '../../src/shared/contract.ts'
import { asPageId } from '../../src/shared/ids.ts'
import { PLUGIN_VERSION } from '../../src/shared/version.ts'
import { FakeResponse, fakeRequest } from './fake-http.ts'

const silentLogger: LoggerLike = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

interface World {
  readonly base: string
  readonly webServer: FakeWebServer
  readonly registry: PageRegistry
  readonly hub: SseHub
  readonly onDesktopAck: ReturnType<typeof vi.fn>
  readonly onAck: ReturnType<typeof vi.fn>
  readonly onChatGptReport: ReturnType<typeof vi.fn>
  readonly unregister: ReturnType<typeof vi.fn>
  close(): Promise<void>
}

class FakeWebServer {
  private routes: WebRouteLike[] = []
  origin = 'http://127.0.0.1'

  register(route: WebRouteLike): () => void {
    this.routes.push(route)
    return () => {
      this.routes = this.routes.filter((candidate) => candidate !== route)
    }
  }

  getOrigin(): string {
    return this.origin
  }

  /** Every registration, in registration order. */
  get registrations(): readonly WebRouteLike[] {
    return this.routes
  }

  match(pathname: string): WebRouteLike | undefined {
    const exact = this.routes.find((route) => route.kind === 'exact' && route.path === pathname)
    if (exact !== undefined) return exact
    let best: WebRouteLike | undefined
    for (const route of this.routes) {
      if (route.kind !== 'prefix') continue
      if (pathname !== route.path && !pathname.startsWith(`${route.path}/`)) continue
      if (best === undefined || route.path.length > best.path.length) best = route
    }
    return best
  }
}

function cookieValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers.cookie
  if (raw === undefined) return undefined
  for (const part of raw.split(';')) {
    const [key, value] = part.trim().split('=')
    if (key === name) return value
  }
  return undefined
}

async function createWorld(options: { issued?: string[] } = {}): Promise<World> {
  const now = 1_767_225_600_000
  const webServer = new FakeWebServer()
  const registry = new PageRegistry({ now: () => now })
  const hub = new SseHub({ now: () => now, pingMs: 60_000 })
  const onAck = vi.fn()
  const onDesktopAck = vi.fn(() => true)
  const issued = new IssuedDeliveries()
  for (const id of options.issued ?? [])
    issued.add(id, { pageId: 'p_0123456789abcdef', targetKind: 'session' })
  const onChatGptReport = vi.fn()
  const unregister = vi.fn(async () => true)
  const disposers: (() => void)[] = []

  const snapshot: StatusSnapshot = {
    version: PLUGIN_VERSION,
    dsh: '0.2.2-rc.5',
    runtime: 'web',
    startedAtMs: now,
    pages: [],
    native: { backend: 'none', available: false, click: 'unsupported', reason: null },
    counters: { deliveries: 0, browser: 0, native: 0, clicks: 0, dropped: 0 },
    sseDropped: 0,
    selfCheck: { ok: true, checks: [] },
    entryUrl: false,
    recentClicks: [],
  }

  const handlers: RouteHandlers = {
    status: createStatusHandler(() => snapshot),
    sw: createSwHandler(
      async () => ({
        body: new TextEncoder().encode('self.addEventListener("install", () => {})'),
        etag: '"test-etag"',
      }),
      silentLogger,
    ),
    events: createEventsHandler(registry, hub),
    'chatgpt-relogin-report': createChatGptReloginReportHandler({ report: onChatGptReport }),
    'pages-report': createPageReportHandler({
      registry,
      limiter: createRateLimiter({ windowMs: 60_000, limit: 120 }),
      now: () => now,
      logger: silentLogger,
      nativeState: (access) => (access === 'local' ? 'unchecked' : 'blocked'),
    }),
    ack: createAckHandler({
      limiter: createRateLimiter({ windowMs: 60_000, limit: 120 }),
      now: () => now,
      logger: silentLogger,
      onAck,
      onDesktopAck,
      issued,
    }),
    raise: createRaiseHandler({
      raiseWindow: async () => ({ ok: true }),
      runtime: () => 'desktop',
      limiter: createRateLimiter({ windowMs: 60_000, limit: 30 }),
      now: () => now,
    }),
    'uninstall-windows': createUninstallWindowsHandler({ unregister }),
  }

  const ctx: HostContext = {
    webServer,
    logger: silentLogger,
    effect: (execute) => {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
      return () => undefined
    },
    on: () => () => undefined,
    get: () => undefined,
  }
  registerRoutes(ctx, { handlers, logger: silentLogger })

  const server = createServer((req, res) => {
    const url = new URL(String(req.url), 'http://placeholder.invalid')
    const route = webServer.match(url.pathname)
    if (route === undefined) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    const cookies = cookieValue(req, 'dsh-test') === '1'
    const role = cookieValue(req, 'role') ?? 'owner'
    if (route.auth === 'deny') {
      res.statusCode = 403
      res.end('forbidden')
      return
    }
    if (route.auth === 'required' && !cookies) {
      res.statusCode = 401
      res.setHeader('content-type', 'text/plain; charset=utf-8')
      res.end('unauthorized')
      return
    }
    const peer: PeerScope | undefined = cookies
      ? { id: 'peer-1', principal: { kind: role } }
      : undefined
    void Promise.resolve(route.handler(req, res, peer)).catch(() => {
      if (!res.headersSent) {
        res.statusCode = 500
        res.end('handler failed')
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  webServer.origin = `http://127.0.0.1:${port}`

  return {
    base: webServer.origin,
    webServer,
    registry,
    hub,
    onAck,
    onDesktopAck,
    onChatGptReport,
    unregister,
    close: async () => {
      hub.closeAll('shutdown')
      for (const dispose of disposers) dispose()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)))
        server.closeAllConnections()
      })
    },
  }
}

const worlds: World[] = []

async function world(options: { issued?: string[] } = {}): Promise<World> {
  const created = await createWorld(options)
  worlds.push(created)
  return created
}

afterEach(async () => {
  await Promise.all(worlds.splice(0).map((item) => item.close()))
})

const owner = { cookie: 'dsh-test=1' }
const ownerClient = { ...owner, 'x-ddn-client': '1' }

function reportBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    pageId: 'p_0123456789abcdef',
    seq: 1,
    focused: true,
    visibility: 'visible',
    sessionId: 'session-a',
    path: '/',
    runtime: 'web',
    ...overrides,
  })
}

describe('route admission', () => {
  it('returns framework-style 401 for a required route without a cookie', async () => {
    const w = await world()
    const response = await fetch(`${w.base}/dnotify/status`)
    expect(response.status).toBe(401)
    expect(await response.text()).toBe('unauthorized')
  })

  it('returns the status snapshot for the owner', async () => {
    const w = await world()
    const response = await fetch(`${w.base}/dnotify/status`, { headers: owner })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = (await response.json()) as Record<string, unknown>
    expect(body.version).toBe(PLUGIN_VERSION)
    expect(body.dsh).toBe('0.2.2-rc.5')
    expect(JSON.stringify(body)).not.toContain('token')
  })

  it('refuses a non-owner peer on status', async () => {
    const w = await world()
    const response = await fetch(`${w.base}/dnotify/status`, {
      headers: { cookie: 'dsh-test=1; role=remote' },
    })
    expect(response.status).toBe(403)
    const body = (await response.json()) as { type: string }
    expect(body.type).toContain('/forbidden')
  })

  it('denies unknown and prefix paths at the route table', async () => {
    const w = await world()
    expect((await fetch(`${w.base}/dnotify/unknown`, { headers: owner })).status).toBe(403)
    expect((await fetch(`${w.base}/dnotify`)).status).toBe(403)
  })

  it('rejects a data route without the client header', async () => {
    const w = await world()
    const response = await fetch(`${w.base}/dnotify/pages/report`, {
      method: 'POST',
      headers: { ...owner, 'content-type': 'application/json' },
      body: reportBody(),
    })
    expect(response.status).toBe(403)
    const body = (await response.json()) as { type: string }
    expect(body.type).toContain('/client-header-required')
  })

  it('rejects a cross-origin data request even with a cookie', async () => {
    const w = await world()
    const response = await fetch(`${w.base}/dnotify/pages/report`, {
      method: 'POST',
      headers: {
        ...ownerClient,
        'content-type': 'application/json',
        origin: 'http://evil.example',
      },
      body: reportBody(),
    })
    expect(response.status).toBe(403)
    const body = (await response.json()) as { type: string }
    expect(body.type).toContain('/origin-mismatch')
  })

  it('accepts only the bounded owner, same-origin relogin report contract', async () => {
    const w = await world()
    const verdict = {
      checkId: 'a'.repeat(32),
      pageId: 'p_0123456789abcdef',
      code: 'token.refresh-terminal',
      lastSyncAt: 1_767_225_600_000,
    }
    const post = (headers: Record<string, string>, value: unknown = verdict) =>
      fetch(`${w.base}/dnotify/chatgpt-relogin-report`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(value),
      })
    const valid = { ...ownerClient, origin: w.base }
    expect((await post({ origin: w.base })).status).toBe(401)
    expect((await post({ ...valid, cookie: 'dsh-test=1; role=remote' })).status).toBe(403)
    expect((await post({ ...owner, origin: w.base })).status).toBe(403)
    expect((await post(ownerClient)).status).toBe(403)
    expect((await post({ ...valid, origin: 'https://example.com' })).status).toBe(403)
    expect((await post({ ...valid, 'sec-fetch-site': 'same-site' })).status).toBe(403)
    expect((await post(valid, { ...verdict, code: 'unbind.done' })).status).toBe(400)
    expect((await post(valid, { ...verdict, extra: 'not allowed' })).status).toBe(400)
    expect((await post(valid, { ...verdict, extra: 'x'.repeat(512) })).status).toBe(413)
    expect(w.onChatGptReport).not.toHaveBeenCalled()
    expect((await post(valid)).status).toBe(204)
    expect(w.onChatGptReport).toHaveBeenCalledExactlyOnceWith(verdict, 'peer-1')
  })

  it('requires an owner and the client header to raise the window', async () => {
    const w = await world()
    expect((await fetch(`${w.base}/dnotify/raise`, { method: 'POST' })).status).toBe(401)
    expect(
      (await fetch(`${w.base}/dnotify/raise`, { method: 'POST', headers: owner })).status,
    ).toBe(403)
    expect(
      (await fetch(`${w.base}/dnotify/raise`, { method: 'POST', headers: ownerClient })).status,
    ).toBe(204)
    expect(
      (
        await fetch(`${w.base}/dnotify/raise`, {
          method: 'POST',
          headers: { ...ownerClient, origin: 'http://evil.example' },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${w.base}/dnotify/raise`, {
          method: 'POST',
          headers: { cookie: 'dsh-test=1; role=remote', 'x-ddn-client': '1' },
        })
      ).status,
    ).toBe(403)
  })

  it('returns 405 for the wrong method on a known route', async () => {
    const w = await world()
    const response = await fetch(`${w.base}/dnotify/status`, { method: 'POST', headers: owner })
    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('GET')
  })

  it('requires explicit confirmation without extra fields before unregistering', async () => {
    const w = await world()
    const post = (value: unknown) =>
      fetch(`${w.base}/dnotify/uninstall-windows`, {
        method: 'POST',
        headers: { ...ownerClient, 'content-type': 'application/json' },
        body: JSON.stringify(value),
      })
    for (const value of [
      {},
      { confirm: false },
      { confirm: 'true' },
      { confirm: true, extra: 1 },
    ]) {
      expect((await post(value)).status).toBe(400)
    }
    expect(w.unregister).not.toHaveBeenCalled()
    const confirmed = await post({ confirm: true })
    expect(confirmed.status).toBe(200)
    expect(await confirmed.json()).toEqual({ removed: true })
    expect(w.unregister).toHaveBeenCalledTimes(1)
  })

  it('requires the owner and a loopback request to unregister Windows keys', async () => {
    const w = await world()
    const body = JSON.stringify({ confirm: true })
    expect(
      (
        await fetch(`${w.base}/dnotify/uninstall-windows`, {
          method: 'POST',
          headers: {
            ...ownerClient,
            'content-type': 'application/json',
            origin: 'http://evil.example',
          },
          body,
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${w.base}/dnotify/uninstall-windows`, {
          method: 'POST',
          headers: {
            cookie: 'dsh-test=1; role=remote',
            'x-ddn-client': '1',
            'content-type': 'application/json',
          },
          body,
        })
      ).status,
    ).toBe(403)
  })
})

describe('route table admission policy', () => {
  it('refuses a required route that reached the guard without a Peer', async () => {
    const w = await world()
    const route = w.webServer.match('/dnotify/status')
    expect(route).toBeDefined()
    const response = new FakeResponse()
    await route?.handler(fakeRequest({ url: '/dnotify/status' }), response.asResponse(), undefined)
    expect(response.statusCode).toBe(403)
    expect(response.body).toContain('需要已认证的 DSH 会话')
  })

  it('registers every measured route with the policy the contract declares', async () => {
    const w = await world()
    for (const route of w.webServer.registrations) {
      if (route.kind !== 'exact') continue
      const spec = ROUTES.find(
        (candidate) => candidate.kind === 'exact' && candidate.path === route.path,
      )
      expect(spec, route.path).toBeDefined()
      expect(route.auth, route.path).toBe(spec?.auth)
    }
    const fallback = w.webServer.registrations.find(
      (route) => route.kind === 'prefix' && route.path === ROUTE_PREFIX,
    )
    expect(fallback?.auth).toBe('deny')
  })

  it('keeps anonymous admission for the worker and the two token entrances only', () => {
    expect(ROUTES.filter((route) => route.auth === 'anonymous').map((route) => route.id)).toEqual([
      'sw',
      'click',
      'activate',
    ])
    expect(ROUTES.filter((route) => route.auth === 'required').map((route) => route.id)).toEqual([
      'events',
      'pages-report',
      'ack',
      'status',
      'firefox-pref',
      'startup-report',
      'chatgpt-relogin-report',
      'raise',
      'uninstall-windows',
    ])
  })

  it('denies an unknown path even without a credential', async () => {
    const w = await world()
    expect((await fetch(`${w.base}/dnotify/unknown`)).status).toBe(403)
  })
})

describe('page reports and acknowledgements', () => {
  it('does not admit a report after its owner scope is revoked during the body read', async () => {
    const registry = new PageRegistry({ now: () => 100 })
    const take = vi.fn(() => ({ allowed: true, retryAfterSec: 0 }))
    const handle = createPageReportHandler({
      registry,
      limiter: { take, size: 0 },
      now: () => 100,
      logger: silentLogger,
      nativeState: () => 'unchecked',
    })
    const lifetime = new AbortController()
    const response = new FakeResponse()
    const pending = handle(
      fakeRequest({
        url: '/dnotify/pages/report',
        method: 'POST',
        headers: { 'content-type': 'application/json', host: 'localhost:1' },
        body: reportBody(),
      }),
      response.asResponse(),
      { id: 'fixture-owner', principal: { kind: 'owner' }, signal: lifetime.signal },
    )
    lifetime.abort()
    await pending
    expect(response.statusCode).toBe(403)
    expect(take).not.toHaveBeenCalled()
    expect(registry.size).toBe(0)
  })

  it('accepts a report, records the page, and refuses a stale sequence', async () => {
    const w = await world()
    const pageId = asPageId('p_0123456789abcdef')
    if (pageId === null) throw new Error('fixture page id is malformed')
    // A page that once held a stream and lost it is what the hint is for.
    w.registry.attach(pageId, true)
    w.registry.detach(pageId)
    const first = await fetch(`${w.base}/dnotify/pages/report`, {
      method: 'POST',
      headers: { ...ownerClient, 'content-type': 'application/json' },
      body: reportBody(),
    })
    expect(first.status).toBe(200)
    expect(first.headers.get('cache-control')).toBe('no-store')
    expect(await first.json()).toEqual({
      accepted: true,
      stream: 'reconnect',
      diagnostics: { access: 'local', native: 'unchecked', defaultFocusGateEnabled: true },
    })
    expect(w.registry.size).toBe(1)

    const stale = await fetch(`${w.base}/dnotify/pages/report`, {
      method: 'POST',
      headers: { ...ownerClient, 'content-type': 'application/json' },
      body: reportBody({ seq: 1, focused: false }),
    })
    expect(await stale.json()).toEqual({ accepted: false, reason: 'stale', stream: 'reconnect' })
  })

  it('requests a new stream after a restart without registering the old stream report', async () => {
    const w = await world()
    const response = await fetch(`${w.base}/dnotify/pages/report`, {
      method: 'POST',
      headers: { ...ownerClient, 'content-type': 'application/json' },
      body: reportBody({ streamSeq: 1 }),
    })
    expect(await response.json()).toEqual({ accepted: false, reason: 'stale', stream: 'reconnect' })
    expect(w.registry.size).toBe(0)
  })

  it('drops the reconnect request once the page holds a stream', async () => {
    const w = await world()
    const pageId = asPageId('p_0123456789abcdef')
    if (pageId === null) throw new Error('fixture page id is malformed')
    w.registry.attach(pageId, true)
    const response = await fetch(`${w.base}/dnotify/pages/report`, {
      method: 'POST',
      headers: { ...ownerClient, 'content-type': 'application/json' },
      body: reportBody(),
    })
    expect(await response.json()).toEqual({
      accepted: true,
      diagnostics: { access: 'local', native: 'unchecked', defaultFocusGateEnabled: true },
    })
  })

  it('reports different access for direct and forwarded requests with the same owner', async () => {
    const w = await world()
    const localId = 'p_0123456789abcdef'
    const remoteId = 'p_fedcba9876543210'
    const headers = { ...ownerClient, origin: w.base, 'content-type': 'application/json' }
    for (const [pageId, forwarded] of [
      [localId, false],
      [remoteId, true],
    ] as const) {
      const response = await fetch(`${w.base}/dnotify/pages/report`, {
        method: 'POST',
        headers: { ...headers, ...(forwarded ? { 'x-forwarded-for': '192.0.2.9' } : {}) },
        body: reportBody({ pageId, runtime: 'desktop' }),
      })
      expect(response.status).toBe(200)
      const access = forwarded ? 'remote' : 'local'
      expect(await response.json()).toEqual({
        accepted: true,
        diagnostics: {
          access,
          native: forwarded ? 'blocked' : 'unchecked',
          defaultFocusGateEnabled: true,
        },
      })
      expect(w.registry.deliveryPages().find((page) => page.pageId === pageId)).toMatchObject({
        access,
        hostDesktop: !forwarded,
      })
      expect(w.registry.remoteObserved).toBe(forwarded)
    }
  })

  it('preserves remote SSE access on a subsequent direct report for the same page', async () => {
    const w = await world()
    const stream = await fetch(`${w.base}/dnotify/events?pageId=p_0123456789abcdef`, {
      headers: { ...ownerClient, 'x-forwarded-for': '192.0.2.9' },
    })
    try {
      expect(stream.status).toBe(200)
      const response = await fetch(`${w.base}/dnotify/pages/report`, {
        method: 'POST',
        headers: { ...ownerClient, 'content-type': 'application/json' },
        body: reportBody({ runtime: 'desktop' }),
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        accepted: true,
        diagnostics: { access: 'remote', native: 'blocked', defaultFocusGateEnabled: true },
      })
    } finally {
      await stream.body?.cancel()
    }
  })

  it('does not ask a page that never held a stream', async () => {
    const w = await world()
    const response = await fetch(`${w.base}/dnotify/pages/report`, {
      method: 'POST',
      headers: { ...ownerClient, 'content-type': 'application/json' },
      body: reportBody(),
    })
    expect(await response.json()).toEqual({
      accepted: true,
      diagnostics: { access: 'local', native: 'unchecked', defaultFocusGateEnabled: true },
    })
  })

  it('rejects malformed or oversized bodies and does not accept client diagnostics', async () => {
    const w = await world()
    const malformed = await fetch(`${w.base}/dnotify/pages/report`, {
      method: 'POST',
      headers: { ...ownerClient, 'content-type': 'application/json' },
      body: '{',
    })
    expect(malformed.status).toBe(400)
    const oversized = await fetch(`${w.base}/dnotify/pages/report`, {
      method: 'POST',
      headers: { ...ownerClient, 'content-type': 'application/json' },
      body: JSON.stringify({ filler: 'x'.repeat(5_000) }),
    })
    expect(oversized.status).toBe(413)
    const spoofed = await fetch(`${w.base}/dnotify/pages/report`, {
      method: 'POST',
      headers: { ...ownerClient, 'content-type': 'application/json' },
      body: reportBody({ diagnostics: { access: 'local', native: 'ready' } }),
    })
    expect(spoofed.status).toBe(400)
    expect(w.registry.size).toBe(0)
  })

  it('responds and closes HTTP/1.1 when an oversized POST is left unfinished', async () => {
    const w = await world()
    const response = Promise.withResolvers<IncomingMessage>()
    const req = request(
      `${w.base}/dnotify/pages/report`,
      {
        method: 'POST',
        headers: {
          ...ownerClient,
          connection: 'keep-alive',
          'content-type': 'application/json',
          'content-length': '8192',
        },
      },
      response.resolve,
    )
    req.on('error', response.reject)
    try {
      req.write(Buffer.alloc(4097, 0x61))
      const res = await response.promise
      res.resume()
      expect(res.statusCode).toBe(413)
      expect(res.headers.connection).toBe('close')
      expect(w.registry.size).toBe(0)
    } finally {
      req.destroy()
    }
  })

  it('isolates local desktop receipts from browser capabilities and rejects forwarded receipts', async () => {
    const deliveryId = 'd_0123456789abcdef'
    const w = await world({ issued: [deliveryId] })
    const ack = { clickId: 'c_0123456789abcdef', deliveryId, result: 'navigated' }
    const desktop = {
      ...ack,
      entry: 'desktop',
      targetKind: 'session',
      pageId: 'p_0123456789abcdef',
      streamSeq: 3,
    }
    const post = async (body: unknown, headers: Record<string, string> = {}) =>
      (
        await fetch(`${w.base}/dnotify/ack`, {
          method: 'POST',
          headers: { ...ownerClient, 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body),
        })
      ).status
    expect(await post({ ...desktop, streamSeq: undefined })).toBe(400)
    expect(await post(desktop, { 'x-forwarded-for': '203.0.113.9' })).toBe(400)
    expect(await post(desktop)).toBe(204)
    expect(w.onDesktopAck).toHaveBeenCalledExactlyOnceWith(desktop)
    expect(w.onAck).not.toHaveBeenCalled()
    expect(await post({ ...ack, entry: 'browser-page' })).toBe(204)
    expect(w.onAck).toHaveBeenCalledTimes(1)
  })

  it('accepts each click id once', async () => {
    const w = await world({ issued: ['d_0123456789abcdef'] })
    const ack = {
      clickId: 'c_0123456789abcdef',
      deliveryId: 'd_0123456789abcdef',
      entry: 'browser-sw',
      result: 'navigated',
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await fetch(`${w.base}/dnotify/ack`, {
        method: 'POST',
        headers: { ...ownerClient, 'content-type': 'application/json' },
        body: JSON.stringify(ack),
      })
      expect(response.status).toBe(204)
    }
    expect(w.onAck).toHaveBeenCalledTimes(1)
  })

  it('ignores acknowledgements for deliveries the host never issued', async () => {
    const w = await world({ issued: ['d_0123456789abcdef'] })
    const unknown = {
      clickId: 'c_aaaaaaaaaaaaaaaa',
      deliveryId: 'd_ffffffffffffffff',
      entry: 'browser-sw',
      result: 'navigated',
    }
    const ignored = await fetch(`${w.base}/dnotify/ack`, {
      method: 'POST',
      headers: { ...ownerClient, 'content-type': 'application/json' },
      body: JSON.stringify(unknown),
    })
    expect(ignored.status).toBe(204)
    expect(w.onAck).not.toHaveBeenCalled()

    // An unknown delivery must not consume the click ID of a valid receipt.
    const valid = { ...unknown, deliveryId: 'd_0123456789abcdef' }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await fetch(`${w.base}/dnotify/ack`, {
        method: 'POST',
        headers: { ...ownerClient, 'content-type': 'application/json' },
        body: JSON.stringify(valid),
      })
      expect(response.status).toBe(204)
    }
    expect(w.onAck).toHaveBeenCalledTimes(1)
    expect(w.onAck).toHaveBeenCalledWith(
      expect.objectContaining({
        clickId: valid.clickId,
        targetKind: 'session',
        pageId: 'p_0123456789abcdef',
      }),
    )
  })
})

describe('service worker and event stream', () => {
  it('serves the worker with scope header and ETag, then 304', async () => {
    const w = await world()
    const response = await fetch(`${w.base}/dnotify/sw.js`)
    expect(response.status).toBe(200)
    expect(response.headers.get('service-worker-allowed')).toBe('/dnotify/')
    expect(response.headers.get('etag')).toBe('"test-etag"')
    expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    const cached = await fetch(`${w.base}/dnotify/sw.js`, {
      headers: { 'if-none-match': '"test-etag"' },
    })
    expect(cached.status).toBe(304)
  })

  it('only binds UI Automation to a direct, report-bound owner stream', async () => {
    const w = await world()
    const id = 'p_0123456789abcdef'
    const attempt = async (seq: number, query: string, headers: Record<string, string>) => {
      const res = await fetch(
        `${w.base}/dnotify/events?pageId=${id}&seq=${seq}&nativeJump=chrome${query}`,
        { headers },
      )
      try {
        return w.hub.jumpChannel(id)?.browser
      } finally {
        await res.body?.cancel()
      }
    }
    const bound = '&reportAfter=0&bindReports=1'
    expect(await attempt(1, '&reportAfter=0', ownerClient)).toBeUndefined()
    expect(await attempt(2, '&bindReports=1', ownerClient)).toBeUndefined()
    expect(
      await attempt(3, bound, { ...ownerClient, cookie: 'dsh-test=1; role=member' }),
    ).toBeUndefined()
    expect(
      await attempt(4, bound, { ...ownerClient, 'x-forwarded-for': '127.0.0.1' }),
    ).toBeUndefined()
    expect(await attempt(5, bound, ownerClient)).toBe('chrome')
  })

  it('checks the report floor before accepting presence on a new stream', async () => {
    const w = await world()
    const url = `${w.base}/dnotify/events?pageId=p_0123456789abcdef&reportAfter=`
    expect((await fetch(`${url}9007199254740992`, { headers: ownerClient })).status).toBe(400)
    const response = await fetch(`${url}3`, { headers: ownerClient })
    expect(response.status).toBe(200)
    const report = (seq: number) =>
      fetch(`${w.base}/dnotify/pages/report`, {
        method: 'POST',
        headers: { ...ownerClient, 'content-type': 'application/json' },
        body: reportBody({ seq }),
      })
    try {
      expect(await (await report(3)).json()).toEqual({ accepted: false, reason: 'stale' })
      expect(w.registry.bestPage()).toBeUndefined()
      const accepted = await (await report(4)).json()
      expect(accepted).toMatchObject({ accepted: true })
      expect(w.registry.bestPage()?.pageId).toBe('p_0123456789abcdef')
    } finally {
      await response.body?.cancel()
    }
  })

  it('opens an authenticated SSE stream and detaches on cancel', async () => {
    const w = await world()
    expect((await fetch(`${w.base}/dnotify/events?pageId=p_0123456789abcdef`)).status).toBe(401)

    const response = await fetch(`${w.base}/dnotify/events?pageId=p_0123456789abcdef`, {
      headers: ownerClient,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    const reader = response.body?.getReader()
    const first = await reader?.read()
    expect(new TextDecoder().decode(first?.value)).toContain('event: hello')
    await reader?.cancel()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const pageId = asPageId('p_0123456789abcdef')
    if (pageId === null) throw new Error('fixture page id is malformed')
    expect(w.registry.get(pageId)?.streams).toBe(0)
  })
})
