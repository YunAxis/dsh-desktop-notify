// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { reportStartup } from '../../src/client/startup.ts'
import { CLIENT_HEADER } from '../../src/shared/contract.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('startup report', () => {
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
