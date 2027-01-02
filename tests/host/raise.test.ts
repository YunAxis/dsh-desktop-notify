// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import { createRateLimiter } from '../../src/host/rate-limit.ts'
import { createRaiseHandler } from '../../src/host/routes/raise.ts'
import type { Runtime } from '../../src/shared/contract.ts'
import { FakeResponse, fakeRequest } from './fake-http.ts'

const NOW = 1_767_225_600_000
const owner = { id: 'peer-1', principal: { kind: 'owner' } } as const

function setup(runtime: Runtime = 'desktop', limit = 2, enabled = () => true) {
  const raiseWindow = vi.fn(async () => ({ ok: true }))
  const handler = createRaiseHandler({
    enabled,
    raiseWindow,
    runtime: () => runtime,
    limiter: createRateLimiter({ windowMs: 60_000, limit }),
    now: () => NOW,
  })
  return { raiseWindow, handler }
}

describe('createRaiseHandler', () => {
  it('asks the host raise port once', async () => {
    const test = setup()
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({ url: '/dnotify/raise', method: 'POST', headers: { host: 'localhost' } }),
      response.asResponse(),
      owner,
    )
    expect(response.statusCode).toBe(204)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(test.raiseWindow).toHaveBeenCalledTimes(1)
  })

  it('distinguishes an unconfirmed foreground from a confirmed restore', async () => {
    const test = setup()
    test.raiseWindow.mockImplementation(async () => ({
      ok: false,
      reason: 'foreground-unconfirmed',
    }))
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({ url: '/dnotify/raise', method: 'POST', headers: { host: 'localhost' } }),
      response.asResponse(),
      owner,
    )
    expect(response.statusCode).toBe(202)
    expect(JSON.parse(response.body)).toEqual({ focused: false, reason: 'foreground-unconfirmed' })
  })

  it('is a no-op on the web runtime', async () => {
    const test = setup('web')
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({ url: '/dnotify/raise', method: 'POST', headers: { host: 'localhost' } }),
      response.asResponse(),
      owner,
    )
    expect(response.statusCode).toBe(204)
    expect(test.raiseWindow).not.toHaveBeenCalled()
  })

  it('refuses stale requests after the owner or the browser channel is withdrawn', async () => {
    for (const revoked of [true, false]) {
      const test = setup('desktop', 2, () => revoked)
      const response = new FakeResponse()
      await test.handler(
        fakeRequest({ url: '/dnotify/raise', method: 'POST', headers: { host: 'localhost' } }),
        response.asResponse(),
        { ...owner, ...(revoked ? { signal: AbortSignal.abort() } : {}) },
      )
      expect(response.statusCode).toBe(403)
      expect(test.raiseWindow).not.toHaveBeenCalled()
    }
  })

  it('withdraws permission for a late shell launch when its owner disconnects', async () => {
    const lifetime = new AbortController()
    let check: (() => boolean) | undefined
    const handler = createRaiseHandler({
      raiseWindow: async (eligible) => {
        check = eligible
        return { ok: true }
      },
      runtime: () => 'desktop',
      now: () => NOW,
      limiter: createRateLimiter({ windowMs: 60000, limit: 1 }),
    })
    await handler(
      fakeRequest({ url: '/dnotify/raise', headers: { host: 'localhost' } }),
      new FakeResponse().asResponse(),
      { ...owner, signal: lifetime.signal },
    )
    expect(check?.()).toBe(true)
    lifetime.abort()
    expect(check?.()).toBe(false)
  })

  it('refuses a non-owner peer', async () => {
    const test = setup()
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({ url: '/dnotify/raise', method: 'POST', headers: { host: 'localhost' } }),
      response.asResponse(),
      { id: 'peer-2', principal: { kind: 'remote' } },
    )
    expect(response.statusCode).toBe(403)
    expect(response.body).toContain('/forbidden')
    expect(test.raiseWindow).not.toHaveBeenCalled()
  })

  it('refuses a request that did not arrive over loopback', async () => {
    const test = setup()
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({ url: '/dnotify/raise', method: 'POST', remoteAddress: '192.0.2.5' }),
      response.asResponse(),
      owner,
    )
    expect(response.statusCode).toBe(403)
    expect(test.raiseWindow).not.toHaveBeenCalled()
  })

  it('does not treat a public origin forwarded over loopback as the local renderer', async () => {
    const test = setup()
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({
        url: '/dnotify/raise',
        method: 'POST',
        headers: { host: 'localhost', origin: 'https://dsh.example.test' },
      }),
      response.asResponse(),
      owner,
    )
    expect(response.statusCode).toBe(403)
    expect(test.raiseWindow).not.toHaveBeenCalled()
  })

  it('reports a failed launcher without exposing details', async () => {
    const test = setup()
    vi.mocked(test.raiseWindow).mockResolvedValue({ ok: false })
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({ url: '/dnotify/raise', method: 'POST', headers: { host: 'localhost' } }),
      response.asResponse(),
      owner,
    )
    expect(response.statusCode).toBe(503)
    expect(response.body).toContain('/server-busy')
    expect(response.body).not.toContain('spawn-failed')
  })

  it('rate limits repeated requests', async () => {
    const test = setup('desktop', 1)
    const first = new FakeResponse()
    await test.handler(
      fakeRequest({ url: '/dnotify/raise', method: 'POST', headers: { host: 'localhost' } }),
      first.asResponse(),
      owner,
    )
    expect(first.statusCode).toBe(204)
    const second = new FakeResponse()
    await test.handler(
      fakeRequest({ url: '/dnotify/raise', method: 'POST', headers: { host: 'localhost' } }),
      second.asResponse(),
      owner,
    )
    expect(second.statusCode).toBe(429)
    expect(second.headers.get('retry-after')).toBe('60')
  })
})
