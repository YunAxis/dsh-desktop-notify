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

function localClick(options: Parameters<typeof fakeRequest>[0]) {
  return fakeRequest({ ...options, headers: { host: '127.0.0.1:3080', ...options.headers } })
}

function clickSetup(runtime: Runtime = 'web', blocked = () => false) {
  const token = tokenService()
  const clicks: ClickRecord[] = []
  const handler = createClickHandler({
    blocked,
    token,
    deepLink,
    limiter: createRateLimiter({ windowMs: 60_000, limit: 2 }),
    runtime: () => runtime,
    now: () => NOW,
    makeClickId: () => 'c_0123456789abcdef' as ClickId,
    recordClick: (row) => clicks.push(row),
  })
  return { token, handler, clicks }
}

describe('createClickHandler', () => {
  it('refuses an indirect, preloaded or revoked OS link without spending it', async () => {
    let disabled = false
    const test = clickSetup('web', () => disabled)
    const raw = test.token.issue({ kind: 'session', sessionId: 'local' }, NOW, 'windows-web')
    const url = `/dnotify/click?t=${raw}`
    for (const options of [
      { remoteAddress: '192.0.2.7' },
      { headers: { host: 'external.example' } },
      { headers: { 'x-forwarded-for': '192.0.2.7' } },
      { headers: { 'sec-fetch-site': 'cross-site' } },
      { headers: { 'sec-purpose': 'prefetch' } },
      { headers: { 'sec-fetch-dest': 'image' } },
    ] as const) {
      const response = new FakeResponse()
      await test.handler(localClick({ url, ...options }), response.asResponse())
      expect(response.statusCode).toBe(403)
    }
    disabled = true
    const stopped = new FakeResponse()
    await test.handler(localClick({ url }), stopped.asResponse())
    expect(stopped.statusCode).toBe(403)
    disabled = false
    const response = new FakeResponse()
    await test.handler(
      localClick({ url, headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } }),
      response.asResponse(),
    )
    expect(response.statusCode).toBe(302)
    expect(test.clicks).toHaveLength(1)
  })

  it('rejects a signed native button at the browser redirect without reserving it', async () => {
    const test = clickSetup()
    const raw = test.token.issue({ kind: 'session', sessionId: 'local' }, NOW, 'windows-desktop')
    const response = new FakeResponse()
    await test.handler(localClick({ url: `/dnotify/click?t=${raw}` }), response.asResponse())
    expect(response.statusCode).toBe(403)
    expect(test.token.consume(raw).ok).toBe(true)
  })

  it('redirects to the deep link when no page is attached', async () => {
    const test = clickSetup()
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const response = new FakeResponse()
    await test.handler(localClick({ url: `/dnotify/click?t=${raw}` }), response.asResponse())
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
    await test.handler(localClick({ url: `/dnotify/click?t=${raw}` }), response.asResponse())
    expect(response.statusCode).toBe(302)
    expect(response.headers.get('location')).toBe('https://example.com/%E4%BD%A0%E5%A5%BD')
    expect(test.clicks).toMatchObject([{ entry: 'http', result: 'navigated', targetKind: 'url' }])
  })

  it('rejects a missing token, an expired token, and a desktop runtime', async () => {
    const test = clickSetup()
    const missing = new FakeResponse()
    await test.handler(localClick({ url: '/dnotify/click' }), missing.asResponse())
    expect(missing.statusCode).toBe(403)

    const expired = createTokenService({
      secret: SECRET,
      audience: ORIGIN,
      ttlMs: 1,
      now: () => NOW,
    }).issue({ kind: 'none' })
    const expiredResponse = new FakeResponse()
    await test.handler(
      localClick({ url: `/dnotify/click?t=${expired}` }),
      expiredResponse.asResponse(),
    )
    expect(expiredResponse.statusCode).toBe(410)

    const desktop = clickSetup('desktop')
    const raw = desktop.token.issue({ kind: 'none' })
    const desktopResponse = new FakeResponse()
    await desktop.handler(
      localClick({ url: `/dnotify/click?t=${raw}` }),
      desktopResponse.asResponse(),
    )
    expect(desktopResponse.statusCode).toBe(410)
    expect(desktopResponse.body).toContain('/desktop-unsupported')
  })

  it('bounds admission work for invalid capabilities too', async () => {
    const test = clickSetup()
    for (const expected of [403, 403, 429]) {
      const response = new FakeResponse()
      await test.handler(localClick({ url: '/dnotify/click?t=placeholder' }), response.asResponse())
      expect(response.statusCode).toBe(expected)
    }
  })

  it('accepts a valid capability after invalid tokens exhausted the shared bucket', async () => {
    const test = clickSetup()
    for (const expected of [403, 403, 429]) {
      const rejected = new FakeResponse()
      await test.handler(localClick({ url: '/dnotify/click?t=placeholder' }), rejected.asResponse())
      expect(rejected.statusCode).toBe(expected)
    }
    const raw = test.token.issue({ kind: 'none' })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = new FakeResponse()
      await test.handler(localClick({ url: `/dnotify/click?t=${raw}` }), response.asResponse())
      expect(response.statusCode).toBe(204)
    }
  })

  it('charges replay of a spent capability to its token bucket', async () => {
    const test = clickSetup()
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const first = new FakeResponse()
    await test.handler(localClick({ url: `/dnotify/click?t=${raw}` }), first.asResponse())
    expect(first.statusCode).toBe(302)
    for (const expected of [409, 429]) {
      const replay = new FakeResponse()
      await test.handler(localClick({ url: `/dnotify/click?t=${raw}` }), replay.asResponse())
      expect(replay.statusCode).toBe(expected)
    }
  })

  it('caps a released capability retry loop per token without using the address bucket', async () => {
    const test = clickSetup()
    const raw = test.token.issue({ kind: 'none' })
    const consume = vi.spyOn(test.token, 'consume')
    const release = vi.spyOn(test.token, 'release')
    for (const expected of [204, 204, 429]) {
      const response = new FakeResponse()
      await test.handler(localClick({ url: `/dnotify/click?t=${raw}` }), response.asResponse())
      expect(response.statusCode).toBe(expected)
    }
    // The rate-limited attempt was rejected before any journal write, so
    // consume and release were called only by the two earlier requests.
    expect(consume).toHaveBeenCalledTimes(2)
    expect(release).toHaveBeenCalledTimes(2)
    const other = test.token.issue({ kind: 'none' })
    const response = new FakeResponse()
    await test.handler(localClick({ url: `/dnotify/click?t=${other}` }), response.asResponse())
    expect(response.statusCode).toBe(204)
  })

  it('rejects a second click after routing the OS-opened tab to DSH', async () => {
    const test = clickSetup()
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const first = new FakeResponse()
    await test.handler(localClick({ url: `/dnotify/click?t=${raw}` }), first.asResponse())
    expect(first.statusCode).toBe(302)
    expect(first.headers.get('location')).toBe(`${ORIGIN}/#dsh-notify=session%3Asession-a`)
    expect(test.clicks).toMatchObject([{ entry: 'http', result: 'navigated', pageId: null }])
    const replay = new FakeResponse()
    await test.handler(localClick({ url: `/dnotify/click?t=${raw}` }), replay.asResponse())
    expect(replay.statusCode).toBe(409)
    expect(replay.body).toContain('/token-reused')
  })
})

function activationRequest(token: string) {
  return fakeRequest({
    url: `/dnotify/activate?t=${token}`,
    method: 'POST',
    headers: { host: '127.0.0.1:3080' },
  })
}

function activateSetup(runtime: Runtime = 'web', limit = 10) {
  const token = tokenService()
  const tickets = new Map<string, string>()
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
    lookupAction: (ticket) => tickets.get(ticket),
    activator,
    limiter: createRateLimiter({ windowMs: 60_000, limit }),
    runtime: () => runtime,
    now: () => NOW,
  })
  return { token, tickets, registry, hub, launcher, handler }
}

describe('createActivateHandler', () => {
  it('accepts a new desktop capability only behind its own ticket, never as a raw bearer', async () => {
    const test = activateSetup('desktop')
    const ticket = `ddnw1.${'a'.repeat(32)}`
    for (const purpose of [
      'windows-web',
      'linux-web',
      'linux-desktop',
      'windows-desktop',
    ] as const) {
      const raw = test.token.issue({ kind: 'session', sessionId: 'test' }, NOW, purpose)
      test.tickets.set(ticket, raw)
      const forged = new FakeResponse()
      await test.handler(activationRequest(raw), forged.asResponse())
      expect(forged.statusCode).toBe(403)
      const mapped = new FakeResponse()
      await test.handler(activationRequest(ticket), mapped.asResponse())
      expect(mapped.statusCode).toBe(purpose === 'windows-desktop' ? 200 : 403)
    }
    expect(test.launcher.open).toHaveBeenCalledOnce()
  })

  it('uses one retry budget for a desktop action and its signed capability', async () => {
    const test = activateSetup('desktop', 2)
    const raw = test.token.issue({ kind: 'none' })
    const ticket = `ddnw1.${'a'.repeat(32)}`
    test.tickets.set(ticket, raw)
    for (const [key, expected] of [
      ['ddnw1.unknown', 403],
      [ticket, 200],
      [raw, 200],
      [ticket, 429],
    ] as const) {
      const response = new FakeResponse()
      await test.handler(activationRequest(key), response.asResponse())
      expect(response.statusCode).toBe(expected)
      expect(response.body).not.toContain(raw)
    }
  })

  it('does not return a click after an uncertain raise with no attached renderer', async () => {
    const test = activateSetup('desktop')
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    vi.mocked(test.launcher.open).mockResolvedValueOnce({ ok: false, reason: 'timeout' })
    const first = new FakeResponse()
    await test.handler(activationRequest(raw), first.asResponse())
    expect(first.statusCode).toBe(500)
    const replay = new FakeResponse()
    await test.handler(activationRequest(raw), replay.asResponse())
    expect(replay.statusCode).toBe(409)
    expect(replay.body).toContain('若目标没有打开，请在 DSH 内手动选择')
    expect(test.launcher.open).toHaveBeenCalledOnce()
  })

  it('refuses indirect, cross-site or ambiguous activations before reserving the token', async () => {
    const test = activateSetup('desktop')
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    for (const [headers, extra] of [
      [{ 'x-forwarded-for': '192.0.2.1' }, ''],
      [{ 'sec-fetch-site': 'cross-site' }, ''],
      [{ host: 'foreign.invalid' }, ''],
      [{}, '&t=another'],
      [{}, '&extra=1'],
    ] as const) {
      const response = new FakeResponse()
      await test.handler(
        fakeRequest({
          url: `/dnotify/activate?t=${raw}${extra}`,
          method: 'POST',
          headers: { host: '127.0.0.1:3080', ...headers },
        }),
        response.asResponse(),
      )
      expect(response.statusCode).toBe(403)
    }
    expect(test.launcher.open).not.toHaveBeenCalled()
    expect(test.token.consume(raw).ok).toBe(true)
  })

  it('reports opened when no page is attached', async () => {
    const test = activateSetup()
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({
        url: `/dnotify/activate?t=${raw}`,
        method: 'POST',
        headers: { host: '127.0.0.1:3080' },
      }),
      response.asResponse(),
    )
    expect(response.statusCode).toBe(200)
    expect(JSON.parse(response.body)).toEqual({ plan: 'opened' })
    expect(test.launcher.open).toHaveBeenCalledWith(`${ORIGIN}/#dsh-notify=session%3Asession-a`)
  })

  it('charges replay of a spent capability to its token bucket', async () => {
    const test = activateSetup('web', 2)
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const first = new FakeResponse()
    await test.handler(activationRequest(raw), first.asResponse())
    expect(first.statusCode).toBe(200)
    for (const expected of [409, 429]) {
      const replay = new FakeResponse()
      await test.handler(activationRequest(raw), replay.asResponse())
      expect(replay.statusCode).toBe(expected)
    }
  })

  it('caps a released capability retry loop per token without using the address bucket', async () => {
    const test = activateSetup('web', 2)
    const raw = test.token.issue({ kind: 'none' })
    const consume = vi.spyOn(test.token, 'consume')
    const release = vi.spyOn(test.token, 'release')
    for (const expected of [200, 200, 429]) {
      const response = new FakeResponse()
      await test.handler(activationRequest(raw), response.asResponse())
      expect(response.statusCode).toBe(expected)
    }
    expect(consume).toHaveBeenCalledTimes(2)
    expect(release).toHaveBeenCalledTimes(2)
    const other = test.token.issue({ kind: 'none' })
    const response = new FakeResponse()
    await test.handler(activationRequest(other), response.asResponse())
    expect(response.statusCode).toBe(200)
  })

  it('opens on the host without navigating an attached LAN page', async () => {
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
      fakeRequest({
        url: `/dnotify/activate?t=${raw}`,
        method: 'POST',
        headers: { host: '127.0.0.1:3080' },
      }),
      response.asResponse(),
    )
    expect(response.statusCode).toBe(200)
    expect(JSON.parse(response.body)).toEqual({ plan: 'opened' })
    expect(test.launcher.open).toHaveBeenCalledWith(`${ORIGIN}/#dsh-notify=session%3Asession-a`)
    expect(test.hub.sendNavigate).not.toHaveBeenCalled()
  })

  it('keeps the token spent when a raised desktop window outlives a failed delivery', async () => {
    const test = activateSetup('desktop')
    test.registry.attach(pageId, true)
    test.registry.report(
      pageId,
      {
        seq: 1,
        focused: true,
        visibility: 'visible',
        sessionId: null,
        path: '/',
        runtime: 'desktop',
      },
      true,
    )
    vi.mocked(test.hub.sendNavigate).mockReturnValue(false)
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const first = new FakeResponse()
    await test.handler(
      fakeRequest({
        url: `/dnotify/activate?t=${raw}`,
        method: 'POST',
        headers: { host: '127.0.0.1:3080' },
      }),
      first.asResponse(),
    )
    expect(first.statusCode).toBe(503)
    expect(first.body).toContain('本次点击不会重复执行')
    expect(first.body).not.toContain('请再点一次通知')
    expect(test.launcher.open).toHaveBeenCalledWith('dsh://open')
    const replay = new FakeResponse()
    await test.handler(
      fakeRequest({
        url: `/dnotify/activate?t=${raw}`,
        method: 'POST',
        headers: { host: '127.0.0.1:3080' },
      }),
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
      fakeRequest({
        url: `/dnotify/activate?t=${raw}`,
        method: 'POST',
        headers: { host: '127.0.0.1:3080' },
      }),
      response.asResponse(),
    )
    expect(JSON.parse(response.body)).toEqual({ plan: 'focused', delivered: false })
    expect(test.launcher.open).toHaveBeenCalledWith('dsh://open')
  })

  it('rejects a missing or invalid token', async () => {
    const test = activateSetup()
    const missing = new FakeResponse()
    await test.handler(
      fakeRequest({
        url: '/dnotify/activate',
        method: 'POST',
        headers: { host: '127.0.0.1:3080' },
      }),
      missing.asResponse(),
    )
    expect(missing.statusCode).toBe(403)
    const invalid = new FakeResponse()
    await test.handler(
      fakeRequest({
        url: '/dnotify/activate?t=ddn1.bad.bad',
        method: 'POST',
        headers: { host: '127.0.0.1:3080' },
      }),
      invalid.asResponse(),
    )
    expect(invalid.statusCode).toBe(403)
  })

  it('keeps the token spent when activation throws', async () => {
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
      fakeRequest({
        url: `/dnotify/activate?t=${raw}`,
        method: 'POST',
        headers: { host: '127.0.0.1:3080' },
      }),
      first.asResponse(),
    )
    expect(first.statusCode).toBe(500)
    // The activation may have taken effect: the retry is a replay, not a fresh attempt.
    const second = new FakeResponse()
    await handler(
      fakeRequest({
        url: `/dnotify/activate?t=${raw}`,
        method: 'POST',
        headers: { host: '127.0.0.1:3080' },
      }),
      second.asResponse(),
    )
    expect(second.statusCode).toBe(409)
    expect(second.body).toContain('/token-reused')
    expect(activator.activate).toHaveBeenCalledTimes(1)
  })

  it('rejects a forwarded URL that already opened its target', async () => {
    const test = activateSetup()
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    const first = new FakeResponse()
    await test.handler(
      fakeRequest({
        url: `/dnotify/activate?t=${raw}`,
        method: 'POST',
        headers: { host: '127.0.0.1:3080' },
      }),
      first.asResponse(),
    )
    expect(first.statusCode).toBe(200)
    const replay = new FakeResponse()
    await test.handler(
      fakeRequest({
        url: `/dnotify/activate?t=${raw}`,
        method: 'POST',
        headers: { host: '127.0.0.1:3080' },
      }),
      replay.asResponse(),
    )
    expect(replay.statusCode).toBe(409)
    expect(replay.body).toContain('/token-reused')
    expect(test.launcher.open).toHaveBeenCalledTimes(1)
  })
})
