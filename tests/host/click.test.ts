// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import { type Activator, createActivator } from '../../src/host/activator.ts'
import type { LoggerLike } from '../../src/host/dsh.ts'
import { buildDeepLink, type DeepLink } from '../../src/host/entry-url.ts'
import type { Launcher } from '../../src/host/launcher.ts'
import type { ClickRecord } from '../../src/host/ledger.ts'
import { PageRegistry } from '../../src/host/page-registry.ts'
import { createRateLimiter } from '../../src/host/rate-limit.ts'
import { createActivateHandler } from '../../src/host/routes/activate.ts'
import { createClickHandler } from '../../src/host/routes/click.ts'
import type { SseHub } from '../../src/host/sse-channel.ts'
import { createTokenService } from '../../src/host/token.ts'
import type { Runtime } from '../../src/shared/contract.ts'
import { type ClickId, makePageId } from '../../src/shared/ids.ts'
import { FakeResponse, fakeRequest } from './fake-http.ts'

const NOW = 1_767_225_600_000
const ORIGIN = 'http://127.0.0.1:3080'
const deepLink: DeepLink = (target) => buildDeepLink(ORIGIN, target)
const SECRET = new Uint8Array(32).fill(3)
const pageId = makePageId(() => 0xcd / 256)

const logger: LoggerLike = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

function tokenService() {
  let issued = 0
  return createTokenService({
    secret: SECRET,
    audience: ORIGIN,
    now: () => NOW,
    random: (bytes) => {
      issued += 1
      return new Uint8Array(bytes).fill(issued)
    },
  })
}

function clickSetup(runtime: Runtime = 'web') {
  const token = tokenService()
  const registry = new PageRegistry({ now: () => NOW })
  const hub = { sendNavigate: vi.fn(() => true) } as unknown as SseHub
  const clicks: ClickRecord[] = []
  const handler = createClickHandler({
    token,
    registry,
    hub,
    deepLink,
    limiter: createRateLimiter({ windowMs: 60_000, limit: 2 }),
    runtime: () => runtime,
    now: () => NOW,
    makeClickId: () => 'c_0123456789abcdef' as ClickId,
    recordClick: (row) => clicks.push(row),
  })
  return { token, registry, hub, handler, clicks }
}

describe('createClickHandler', () => {
  it('redirects to the deep link when no page is attached', async () => {
    const test = clickSetup()
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const response = new FakeResponse()
    await test.handler(fakeRequest({ url: `/dnotify/click?t=${raw}` }), response.asResponse())
    expect(response.statusCode).toBe(302)
    expect(response.headers.get('location')).toBe(`${ORIGIN}/#dsh-notify=session%3Asession-a`)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(test.clicks).toMatchObject([
      { clickId: 'c_0123456789abcdef', entry: 'http', result: 'navigated', targetKind: 'session' },
    ])
  })

  it('percent-encodes a non-Latin URL target before writing the redirect header', async () => {
    const test = clickSetup()
    const raw = test.token.issue({ kind: 'url', url: 'https://example.com/你好' })
    const response = new FakeResponse()
    await test.handler(fakeRequest({ url: `/dnotify/click?t=${raw}` }), response.asResponse())
    expect(response.statusCode).toBe(302)
    expect(response.headers.get('location')).toBe('https://example.com/%E4%BD%A0%E5%A5%BD')
    expect(test.clicks).toMatchObject([{ entry: 'http', result: 'navigated', targetKind: 'url' }])
  })

  it('delivers and sends the system tab into DSH when a page exists', async () => {
    const test = clickSetup()
    test.registry.attach(pageId)
    test.registry.report(pageId, {
      seq: 1,
      focused: false,
      visibility: 'visible',
      sessionId: null,
      path: '/',
      runtime: 'web',
    })
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const response = new FakeResponse()
    await test.handler(fakeRequest({ url: `/dnotify/click?t=${raw}` }), response.asResponse())
    // The OS already opened this tab; a static explanation would park the user
    // there. The existing page switches over SSE and the tab lands in DSH.
    expect(response.statusCode).toBe(302)
    expect(response.headers.get('location')).toBe(`${ORIGIN}/#dsh-notify=session%3Asession-a`)
    expect(test.hub.sendNavigate).toHaveBeenCalledTimes(1)
    expect(test.clicks).toMatchObject([
      { entry: 'http', result: 'navigated', targetKind: 'session', pageId: pageId },
    ])
  })

  it('shares the same credential-free link with both tabs', async () => {
    const test = clickSetup()
    test.registry.attach(pageId)
    test.registry.report(pageId, {
      seq: 1,
      focused: false,
      visibility: 'visible',
      sessionId: null,
      path: '/',
      runtime: 'web',
    })
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const response = new FakeResponse()
    await test.handler(fakeRequest({ url: `/dnotify/click?t=${raw}` }), response.asResponse())
    const location = response.headers.get('location')
    expect(location).toBe(`${ORIGIN}/#dsh-notify=session%3Asession-a`)
    expect(test.hub.sendNavigate).toHaveBeenCalledWith(
      pageId,
      expect.objectContaining({ deepLink: location }),
    )
  })

  it('rejects a missing token, an expired token, and a desktop runtime', async () => {
    const test = clickSetup()
    const missing = new FakeResponse()
    await test.handler(fakeRequest({ url: '/dnotify/click' }), missing.asResponse())
    expect(missing.statusCode).toBe(403)

    const expired = createTokenService({
      secret: SECRET,
      audience: ORIGIN,
      ttlMs: 1,
      now: () => NOW,
    }).issue({ kind: 'none' })
    const expiredResponse = new FakeResponse()
    await test.handler(
      fakeRequest({ url: `/dnotify/click?t=${expired}` }),
      expiredResponse.asResponse(),
    )
    expect(expiredResponse.statusCode).toBe(410)

    const desktop = clickSetup('desktop')
    const raw = desktop.token.issue({ kind: 'none' })
    const desktopResponse = new FakeResponse()
    await desktop.handler(
      fakeRequest({ url: `/dnotify/click?t=${raw}` }),
      desktopResponse.asResponse(),
    )
    expect(desktopResponse.statusCode).toBe(410)
    expect(desktopResponse.body).toContain('/desktop-unsupported')
  })

  it('bounds admission work for invalid capabilities too', async () => {
    const test = clickSetup()
    for (const expected of [403, 403, 429]) {
      const response = new FakeResponse()
      await test.handler(
        fakeRequest({ url: '/dnotify/click?t=placeholder' }),
        response.asResponse(),
      )
      expect(response.statusCode).toBe(expected)
    }
    expect(test.hub.sendNavigate).not.toHaveBeenCalled()
  })

  it('rate limits repeated entrances', async () => {
    const test = clickSetup()
    const raw = test.token.issue({ kind: 'none' })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = new FakeResponse()
      await test.handler(fakeRequest({ url: `/dnotify/click?t=${raw}` }), response.asResponse())
      expect(response.statusCode).toBe(204)
    }
    const limited = new FakeResponse()
    await test.handler(fakeRequest({ url: `/dnotify/click?t=${raw}` }), limited.asResponse())
    expect(limited.statusCode).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('60')
  })

  it('rejects a second click of a notification that already navigated', async () => {
    const test = clickSetup()
    test.registry.attach(pageId)
    test.registry.report(pageId, {
      seq: 1,
      focused: false,
      visibility: 'visible',
      sessionId: null,
      path: '/',
      runtime: 'web',
    })
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const first = new FakeResponse()
    await test.handler(fakeRequest({ url: `/dnotify/click?t=${raw}` }), first.asResponse())
    expect(first.statusCode).toBe(302)
    const replay = new FakeResponse()
    await test.handler(fakeRequest({ url: `/dnotify/click?t=${raw}` }), replay.asResponse())
    expect(replay.statusCode).toBe(409)
    expect(replay.body).toContain('/token-reused')
    expect(test.hub.sendNavigate).toHaveBeenCalledTimes(1)
  })

  it('still sends the tab to the target when the page vanished mid-click', async () => {
    const test = clickSetup()
    test.registry.attach(pageId)
    test.registry.report(pageId, {
      seq: 1,
      focused: false,
      visibility: 'visible',
      sessionId: null,
      path: '/',
      runtime: 'web',
    })
    vi.mocked(test.hub.sendNavigate).mockReturnValue(false)
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const first = new FakeResponse()
    await test.handler(fakeRequest({ url: `/dnotify/click?t=${raw}` }), first.asResponse())
    // The tab is a working entrance even when the SSE write failed.
    expect(first.statusCode).toBe(302)
    expect(first.headers.get('location')).toBe(`${ORIGIN}/#dsh-notify=session%3Asession-a`)
    expect(test.clicks).toMatchObject([{ entry: 'http', result: 'not-ready', pageId: pageId }])
    // The tab already navigated, so the click has an effect: the token stays
    // spent and a second click cannot open another navigation.
    const second = new FakeResponse()
    await test.handler(fakeRequest({ url: `/dnotify/click?t=${raw}` }), second.asResponse())
    expect(second.statusCode).toBe(409)
    expect(second.body).toContain('/token-reused')
    expect(test.hub.sendNavigate).toHaveBeenCalledTimes(1)
  })
})

function activateSetup(runtime: Runtime = 'web') {
  const token = tokenService()
  const registry = new PageRegistry({ now: () => NOW })
  const hub = { sendNavigate: vi.fn(() => true) } as unknown as SseHub
  const launcher = { open: vi.fn(async () => ({ ok: true as const })) } as unknown as Launcher
  const activator = createActivator({
    registry,
    hub,
    deepLink,
    launcher,
    now: () => NOW,
    log: logger,
    runtime: () => runtime,
    makeClickId: () => 'c_0123456789abcdef' as ClickId,
  })
  const handler = createActivateHandler({
    token,
    activator,
    limiter: createRateLimiter({ windowMs: 60_000, limit: 10 }),
    runtime: () => runtime,
    now: () => NOW,
  })
  return { token, registry, hub, launcher, handler }
}

describe('createActivateHandler', () => {
  it('reports opened when no page is attached', async () => {
    const test = activateSetup()
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({ url: `/dnotify/activate?t=${raw}`, method: 'POST' }),
      response.asResponse(),
    )
    expect(response.statusCode).toBe(200)
    expect(JSON.parse(response.body)).toEqual({ plan: 'opened' })
    expect(test.launcher.open).toHaveBeenCalledWith(`${ORIGIN}/#dsh-notify=session%3Asession-a`)
  })

  it('reports delivered with the page id when a page accepts the navigation', async () => {
    const test = activateSetup()
    test.registry.attach(pageId)
    test.registry.report(pageId, {
      seq: 1,
      focused: true,
      visibility: 'visible',
      sessionId: null,
      path: '/',
      runtime: 'web',
    })
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({ url: `/dnotify/activate?t=${raw}`, method: 'POST' }),
      response.asResponse(),
    )
    expect(response.statusCode).toBe(200)
    expect(JSON.parse(response.body)).toEqual({ plan: 'delivered', delivered: true, pageId })
  })

  it('keeps the token spent when a raised desktop window outlives a failed delivery', async () => {
    const test = activateSetup('desktop')
    test.registry.attach(pageId)
    test.registry.report(pageId, {
      seq: 1,
      focused: true,
      visibility: 'visible',
      sessionId: null,
      path: '/',
      runtime: 'desktop',
    })
    vi.mocked(test.hub.sendNavigate).mockReturnValue(false)
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const first = new FakeResponse()
    await test.handler(
      fakeRequest({ url: `/dnotify/activate?t=${raw}`, method: 'POST' }),
      first.asResponse(),
    )
    expect(first.statusCode).toBe(503)
    expect(first.body).toContain('本次点击不会重复执行')
    expect(first.body).not.toContain('请再点一次通知')
    expect(test.launcher.open).toHaveBeenCalledWith('dsh://open')
    const replay = new FakeResponse()
    await test.handler(
      fakeRequest({ url: `/dnotify/activate?t=${raw}`, method: 'POST' }),
      replay.asResponse(),
    )
    expect(replay.statusCode).toBe(409)
    expect(replay.body).toContain('/token-reused')
  })

  it('reports focused without delivery on a desktop with no page', async () => {
    const test = activateSetup('desktop')
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({ url: `/dnotify/activate?t=${raw}`, method: 'POST' }),
      response.asResponse(),
    )
    expect(JSON.parse(response.body)).toEqual({ plan: 'focused', delivered: false })
    expect(test.launcher.open).toHaveBeenCalledWith('dsh://open')
  })

  it('rejects a missing or invalid token', async () => {
    const test = activateSetup()
    const missing = new FakeResponse()
    await test.handler(
      fakeRequest({ url: '/dnotify/activate', method: 'POST' }),
      missing.asResponse(),
    )
    expect(missing.statusCode).toBe(403)
    const invalid = new FakeResponse()
    await test.handler(
      fakeRequest({ url: '/dnotify/activate?t=ddn1.bad.bad', method: 'POST' }),
      invalid.asResponse(),
    )
    expect(invalid.statusCode).toBe(403)
  })

  it('returns the reservation when activation throws', async () => {
    const test = activateSetup()
    const activator = {
      activate: vi.fn(async () => {
        throw new Error('boom')
      }),
    } as unknown as Activator
    const handler = createActivateHandler({
      token: test.token,
      activator,
      limiter: createRateLimiter({ windowMs: 60_000, limit: 10 }),
      runtime: () => 'web',
      now: () => NOW,
    })
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const first = new FakeResponse()
    await handler(
      fakeRequest({ url: `/dnotify/activate?t=${raw}`, method: 'POST' }),
      first.asResponse(),
    )
    expect(first.statusCode).toBe(500)
    // The token was released: the retry fails the same way, not as a replay.
    const second = new FakeResponse()
    await handler(
      fakeRequest({ url: `/dnotify/activate?t=${raw}`, method: 'POST' }),
      second.asResponse(),
    )
    expect(second.statusCode).toBe(500)
    expect(second.body).not.toContain('/token-reused')
  })

  it('rejects a forwarded URL that already opened its target', async () => {
    const test = activateSetup()
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const first = new FakeResponse()
    await test.handler(
      fakeRequest({ url: `/dnotify/activate?t=${raw}`, method: 'POST' }),
      first.asResponse(),
    )
    expect(first.statusCode).toBe(200)
    const replay = new FakeResponse()
    await test.handler(
      fakeRequest({ url: `/dnotify/activate?t=${raw}`, method: 'POST' }),
      replay.asResponse(),
    )
    expect(replay.statusCode).toBe(409)
    expect(replay.body).toContain('/token-reused')
    expect(test.launcher.open).toHaveBeenCalledTimes(1)
  })
})
