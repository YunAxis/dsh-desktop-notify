// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import { DESKTOP_OPEN_URL } from '../../src/host/desktop.ts'
import type { Launcher } from '../../src/host/launcher.ts'
import { createRateLimiter } from '../../src/host/rate-limit.ts'
import { createRaiseHandler } from '../../src/host/routes/raise.ts'
import type { Runtime } from '../../src/shared/contract.ts'
import { FakeResponse, fakeRequest } from './fake-http.ts'

const NOW = 1_767_225_600_000

function setup(runtime: Runtime = 'desktop', limit = 2) {
  const launcher = {
    open: vi.fn(async () => ({ ok: true as const })),
  } as unknown as Launcher
  const handler = createRaiseHandler({
    launcher,
    runtime: () => runtime,
    limiter: createRateLimiter({ windowMs: 60_000, limit }),
    now: () => NOW,
  })
  return { launcher, handler }
}

describe('createRaiseHandler', () => {
  it('raises the desktop shell through its fixed protocol URL', async () => {
    const test = setup()
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({ url: '/dnotify/raise', method: 'POST' }),
      response.asResponse(),
    )
    expect(response.statusCode).toBe(204)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(test.launcher.open).toHaveBeenCalledWith(DESKTOP_OPEN_URL)
  })

  it('is a no-op on the web runtime', async () => {
    const test = setup('web')
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({ url: '/dnotify/raise', method: 'POST' }),
      response.asResponse(),
    )
    expect(response.statusCode).toBe(204)
    expect(test.launcher.open).not.toHaveBeenCalled()
  })

  it('reports a failed launcher without exposing details', async () => {
    const test = setup()
    vi.mocked(test.launcher.open).mockResolvedValue({ ok: false, reason: 'spawn-failed' })
    const response = new FakeResponse()
    await test.handler(
      fakeRequest({ url: '/dnotify/raise', method: 'POST' }),
      response.asResponse(),
    )
    expect(response.statusCode).toBe(503)
    expect(response.body).toContain('/server-busy')
    expect(response.body).not.toContain('spawn-failed')
  })

  it('rate limits repeated requests', async () => {
    const test = setup('desktop', 1)
    const first = new FakeResponse()
    await test.handler(fakeRequest({ url: '/dnotify/raise', method: 'POST' }), first.asResponse())
    expect(first.statusCode).toBe(204)
    const second = new FakeResponse()
    await test.handler(fakeRequest({ url: '/dnotify/raise', method: 'POST' }), second.asResponse())
    expect(second.statusCode).toBe(429)
    expect(second.headers.get('retry-after')).toBe('60')
  })
})
