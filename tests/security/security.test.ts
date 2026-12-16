// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import type { HostContext, LoggerLike, WebRouteLike } from '../../src/host/dsh.ts'
import { buildDeepLink } from '../../src/host/entry-url.ts'
import { PageRegistry } from '../../src/host/page-registry.ts'
import { createRateLimiter } from '../../src/host/rate-limit.ts'
import { createClickHandler } from '../../src/host/routes/click.ts'
import { createEventsHandler } from '../../src/host/routes/events.ts'
import { registerRoutes } from '../../src/host/routes/index.ts'
import { SseHub } from '../../src/host/sse-channel.ts'
import { createTokenService } from '../../src/host/token.ts'
import { makePageId } from '../../src/shared/ids.ts'
import { FakeResponse, fakeRequest } from '../host/fake-http.ts'

const NOW = 1_767_225_600_000
const ORIGIN = 'http://127.0.0.1:3080'
const SECRET = new Uint8Array(32).fill(5)

function setup() {
  const token = createTokenService({
    secret: SECRET,
    audience: ORIGIN,
    now: () => NOW,
    random: (bytes) => new Uint8Array(bytes).fill(6),
  })
  const registry = new PageRegistry({ now: () => NOW })
  const pageId = makePageId(() => 0x34 / 256)
  registry.attach(pageId)
  registry.report(pageId, {
    seq: 1,
    focused: true,
    visibility: 'visible',
    sessionId: 'session-a',
    path: '/',
    runtime: 'web',
  })
  const hub = { sendNavigate: vi.fn(() => true) } as unknown as SseHub
  const handler = createClickHandler({
    token,
    registry,
    hub,
    deepLink: (target) => buildDeepLink(`${ORIGIN}/?token=entry-placeholder`, target),
    limiter: createRateLimiter({ windowMs: 60_000, limit: 10 }),
    runtime: () => 'web',
    now: () => NOW,
  })
  return { token, handler }
}

describe('click fallback page', () => {
  it('never echoes the capability token into the redirect', async () => {
    const test = setup()
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({ url: `/dnotify/click?t=${encodeURIComponent(raw)}` }),
      response.asResponse(),
    )
    // The OS-opened tab is sent into DSH; the capability token that authorized
    // this click never reaches the Location or any body.
    expect(response.statusCode).toBe(302)
    const location = response.headers.get('location') ?? ''
    expect(location).toBe(`${ORIGIN}/#dsh-notify=session%3Asession-a`)
    expect(location).not.toContain('ddn1.')
    expect(location).not.toContain(raw)
    expect(response.body).not.toContain(raw)
    expect(response.body).not.toContain('<script')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('rejects a token minted for another instance', async () => {
    const test = setup()
    const foreign = createTokenService({
      secret: SECRET,
      audience: 'http://127.0.0.1:3999',
      now: () => NOW,
    }).issue({ kind: 'session', sessionId: 'session-a' })
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({ url: `/dnotify/click?t=${encodeURIComponent(foreign)}` }),
      response.asResponse(),
    )
    expect(response.statusCode).toBe(403)
    expect(response.body).toContain('/token-invalid')
  })
})

describe('notification data routes', () => {
  it('requires a live owner Peer before exposing notification data', async () => {
    const log: LoggerLike = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const routes: WebRouteLike[] = []
    const ctx: HostContext = {
      webServer: {
        register: (route) => {
          routes.push(route)
          return () => undefined
        },
        getOrigin: () => ORIGIN,
      },
      logger: log,
      effect: (execute) => {
        execute()
        return () => undefined
      },
      on: () => () => undefined,
      get: () => undefined,
    }
    const status = vi.fn<WebRouteLike['handler']>((_req, res) => {
      res.statusCode = 204
      res.end()
    })
    registerRoutes(ctx, { handlers: { status }, logger: log })
    const handler = routes.find((route) => route.path === '/dnotify/status')?.handler
    expect(handler).toBeTypeOf('function')
    for (const peer of [
      undefined,
      { id: 'limited', principal: { kind: 'guest' } },
      { id: 'closed', principal: { kind: 'owner' }, signal: AbortSignal.abort() },
    ]) {
      const response = new FakeResponse()
      await handler?.(
        fakeRequest({ url: '/dnotify/status', headers: { 'x-ddn-client': '1' } }),
        response.asResponse(),
        peer,
      )
      expect(response.statusCode).toBe(403)
    }
    expect(status).not.toHaveBeenCalled()

    const owner = new FakeResponse()
    await handler?.(
      fakeRequest({ url: '/dnotify/status', headers: { 'x-ddn-client': '1' } }),
      owner.asResponse(),
      {
        id: 'owner',
        principal: { kind: 'owner' },
      },
    )
    expect(owner.statusCode).toBe(204)
    expect(status).toHaveBeenCalledTimes(1)
  })
})

it('disconnects an open notification stream when its owner is revoked', async () => {
  const registry = new PageRegistry({ now: () => NOW })
  const hub = new SseHub()
  const owner = new AbortController()
  const response = new FakeResponse()
  const pageId = makePageId(() => 0.5)
  await createEventsHandler(registry, hub)(
    fakeRequest({ url: `/dnotify/events?pageId=${pageId}` }),
    response.asResponse(),
    { id: 'owner', principal: { kind: 'owner' }, signal: owner.signal },
  )
  expect(hub.size).toBe(1)
  owner.abort()
  expect(response.destroyed).toBe(true)
  response.emit('close')
  expect(hub.size).toBe(0)
  expect(registry.get(pageId)?.streams).toBe(0)
})
