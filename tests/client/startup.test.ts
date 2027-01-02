// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStartupReporter } from '../../src/client/startup.ts'
import { CLIENT_HEADER } from '../../src/shared/contract.ts'

const { report: reportStartup } = createStartupReporter()

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('startup report', () => {
  it('cancels the page-local quiet update read on shutdown and releases every timer', async () => {
    vi.useFakeTimers()
    const reporter = createStartupReporter()
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ updatable: 1, packages: [{ name: 'example' }] }))
      .mockReturnValueOnce(new Promise(() => undefined))
    vi.stubGlobal('fetch', fetchMock)
    const pending = reporter.report({ startupMarket: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    reporter.cancel()
    await pending
    expect(fetchMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('enforces the total budget even if a response body never resolves', async () => {
    vi.useFakeTimers()
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(new ReadableStream()))
      .mockResolvedValueOnce(Response.json({}))
    vi.stubGlobal('fetch', fetchMock)
    const pending = reportStartup({ startupMarket: true })
    await vi.advanceTimersByTimeAsync(7_000)
    await pending
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe('{"updatable":null}')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels the retry when the next greeting no longer requests market data', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(async () => ({ ok: false }))
    vi.stubGlobal('fetch', fetchMock)
    const first = reportStartup({ startupMarket: true })
    await vi.advanceTimersByTimeAsync(0)
    await reportStartup({})
    await vi.advanceTimersByTimeAsync(1_000)
    await first
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not leak a cancelled read into a fresh request when fetch ignores abort', async () => {
    const old = Promise.withResolvers<Response>()
    const fetchMock = vi
      .fn<typeof fetch>(async () => Response.json({ updatable: 2 }))
      .mockReturnValueOnce(old.promise)
    vi.stubGlobal('fetch', fetchMock)
    const first = reportStartup({ startupMarket: true })
    await reportStartup({})
    const next = reportStartup({ startupMarket: true })
    old.resolve(Response.json({ updatable: 99 }))
    await Promise.all([first, next])
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    const reports = fetchMock.mock.calls.filter(([url]) => url === '/dnotify/startup-report')
    expect(reports.map(([, init]) => init?.body)).toEqual([JSON.stringify({ updatable: 2 })])
  })

  it('does not query or report to the market without an explicit host request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await reportStartup({})
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reads dsh-market and posts the upgrade count', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/dsh-market/api/v1/updates/summary') {
        return { ok: true, json: async () => ({ updatable: 3 }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    await reportStartup({ startupMarket: true })
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/dsh-market/api/v1/updates/summary',
      expect.objectContaining({ credentials: 'same-origin', cache: 'no-store' }),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/dnotify/startup-report',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ [CLIENT_HEADER]: '1' }),
        body: JSON.stringify({ updatable: 3 }),
      }),
    )
  })

  it('subtracts updates the market is set never to remind about', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/dsh-market/api/v1/updates/summary') {
        return {
          ok: true,
          json: async () => ({
            updatable: 3,
            packages: [{ name: 'a' }, { name: 'b' }, { name: 'c' }],
          }),
        }
      }
      if (url === '/dsh-market/update-notifications') {
        return { ok: true, json: async () => ({ updateExempt: ['b'] }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    await reportStartup({ startupMarket: true })
    const report = fetchMock.mock.calls.find(([url]) => url === '/dnotify/startup-report')
    expect(report?.[1]).toEqual(expect.objectContaining({ body: JSON.stringify({ updatable: 2 }) }))
    expect(fetchMock).toHaveBeenCalledTimes(3)
    for (const [, init] of fetchMock.mock.calls) {
      expect(init).toMatchObject({
        mode: 'same-origin',
        redirect: 'error',
        referrerPolicy: 'origin',
      })
    }
  })

  it('does not parse a redirected market response, even when the status is successful', async () => {
    const json = vi.fn()
    const redirected = { ok: true, redirected: true, json }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(redirected)
      .mockResolvedValueOnce(Response.json({ updatable: 1, packages: [{ name: 'a' }] }))
      .mockResolvedValueOnce(redirected)
      .mockResolvedValueOnce(Response.json({ ok: true }))
    vi.stubGlobal('fetch', fetchMock)
    await reportStartup({ startupMarket: true })
    expect(json).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/dnotify/startup-report',
      expect.objectContaining({ body: JSON.stringify({ updatable: 1 }) }),
    )
  })

  it('keeps the public count when the never-remind snapshot is unavailable', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/dsh-market/api/v1/updates/summary') {
        return {
          ok: true,
          json: async () => ({
            updatable: 2,
            packages: [{ name: 'a' }, { name: 'b' }],
          }),
        }
      }
      if (url === '/dsh-market/update-notifications') {
        return { ok: false, json: async () => ({}) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    await reportStartup({ startupMarket: true })
    const report = fetchMock.mock.calls.find(([url]) => url === '/dnotify/startup-report')
    expect(report?.[1]).toEqual(expect.objectContaining({ body: JSON.stringify({ updatable: 2 }) }))
  })

  it.each([1, 3])('skips reminder lookup for public count %i and two rows', async (updatable) => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/dsh-market/api/v1/updates/summary') {
        return {
          ok: true,
          json: async () => ({ updatable, packages: [{ name: 'a' }, { name: 'b' }] }),
        }
      }
      return { ok: true, json: async () => ({ updateExempt: ['a'] }) }
    })
    vi.stubGlobal('fetch', fetchMock)

    await reportStartup({ startupMarket: true })

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/dsh-market/api/v1/updates/summary',
      '/dnotify/startup-report',
    ])
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/dnotify/startup-report',
      expect.objectContaining({ body: JSON.stringify({ updatable }) }),
    )
  })

  it('keeps the public count when a package row is malformed', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/dsh-market/api/v1/updates/summary') {
        return {
          ok: true,
          json: async () => ({
            updatable: 2,
            packages: [{ name: 'a' }, null],
          }),
        }
      }
      if (url === '/dsh-market/update-notifications') {
        return { ok: true, json: async () => ({ updateExempt: ['a'] }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    await reportStartup({ startupMarket: true })
    const report = fetchMock.mock.calls.find(([url]) => url === '/dnotify/startup-report')
    expect(report?.[1]).toEqual(expect.objectContaining({ body: JSON.stringify({ updatable: 2 }) }))
  })

  it('reports null after one retry when the market is absent', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/dsh-market/api/v1/updates/summary') return { ok: false, json: async () => ({}) }
      return { ok: true, json: async () => ({ ok: true }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    await reportStartup({ startupMarket: true })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '/dnotify/startup-report',
      expect.objectContaining({ body: JSON.stringify({ updatable: null }) }),
    )
  })

  it('shares one market read between concurrent reports', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/dsh-market/api/v1/updates/summary') {
        return { ok: true, json: async () => ({ updatable: 1 }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    const first = reportStartup({ startupMarket: true })
    const second = reportStartup({ startupMarket: true })
    expect(second).toBe(first)
    await Promise.all([first, second])
    const marketReads = fetchMock.mock.calls.filter(
      ([url]) => url === '/dsh-market/api/v1/updates/summary',
    )
    expect(marketReads).toHaveLength(1)
  })
})
