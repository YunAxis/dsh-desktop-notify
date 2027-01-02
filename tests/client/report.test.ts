// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import { postAck, postPageReport } from '../../src/client/report.ts'
import { CLIENT_HEADER, CLIENT_HEADER_VALUE, type PageReport } from '../../src/shared/contract.ts'

const report: PageReport = {
  pageId: 'p_0123456789abcdef',
  seq: 7,
  focused: true,
  visibility: 'visible',
  sessionId: null,
  path: '/',
  runtime: 'web',
  permission: 'granted',
  browserReady: true,
}

const unconfirmed = { status: 'failed', reconnect: false }

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('postAck', () => {
  it.each(['browser-page', 'browser-sw'] as const)(
    'keeps %s click reports local and contains failures',
    async (entry) => {
      const send = vi.fn<typeof fetch>().mockRejectedValue(new Error('redirect'))
      vi.stubGlobal('fetch', send)
      try {
        const ack = {
          clickId: 'c_0123456789abcdef',
          deliveryId: 'd_0123456789abcdef',
          result: 'focus-failed',
          entry,
        } as const
        await postAck(ack)
        expect(send).toHaveBeenCalledExactlyOnceWith(
          '/dnotify/ack',
          expect.objectContaining({
            mode: 'same-origin',
            redirect: 'error',
            referrerPolicy: 'origin',
            credentials: 'same-origin',
            cache: 'no-store',
            method: 'POST',
            headers: expect.objectContaining({ [CLIENT_HEADER]: CLIENT_HEADER_VALUE }),
            signal: expect.any(AbortSignal),
            body: JSON.stringify(ack),
          }),
        )
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )
})

describe('postPageReport', () => {
  it('sends the client header and asks for a reconnect when the host does', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      response({ accepted: true, stream: 'reconnect' }),
    )
    const result = await postPageReport(report, { fetchImpl })
    expect(result).toEqual({ status: 'accepted', reconnect: true })
    const init = fetchImpl.mock.calls[0]?.[1]
    expect(init?.method).toBe('POST')
    expect(init).toMatchObject({
      mode: 'same-origin',
      redirect: 'error',
      referrerPolicy: 'origin',
    })
    expect(new Headers(init?.headers).get(CLIENT_HEADER)).toBe(CLIENT_HEADER_VALUE)
    expect(init?.keepalive).toBeFalsy()
  })

  it('never confirms desktop permissions from a redirected response', async () => {
    const answer = response({ accepted: true })
    Object.defineProperty(answer, 'redirected', { value: true })
    expect(
      await postPageReport({ ...report, runtime: 'desktop' }, { fetchImpl: async () => answer }),
    ).toEqual(unconfirmed)
  })

  it('keeps only bounded diagnostics from an accepted report', async () => {
    const fetchImpl = async () =>
      response({
        accepted: true,
        stream: 'reconnect',
        diagnostics: {
          access: 'local',
          native: 'blocked',
          defaultFocusGateEnabled: false,
          ignored: 'extra',
        },
      })
    expect(await postPageReport(report, { fetchImpl })).toEqual({
      status: 'accepted',
      reconnect: true,
      diagnostics: { access: 'local', native: 'blocked', defaultFocusGateEnabled: false },
    })
  })

  it('allows only conditional button or display-only hints for unchecked local Desktop hosts', async () => {
    const read = async (desktopClick: string, access = 'local', native = 'ready') => {
      const result = await postPageReport(
        { ...report, runtime: 'desktop' },
        {
          fetchImpl: async () =>
            response({ accepted: true, diagnostics: { access, native, desktopClick } }),
        },
      )
      return result.status === 'accepted' ? result.diagnostics : null
    }
    expect(await read('button')).toHaveProperty('desktopClick', 'button')
    expect(await read('button', 'local', 'unchecked')).toHaveProperty('desktopClick', 'button')
    expect(await read('display', 'local', 'unchecked')).toHaveProperty('desktopClick', 'display')
    expect(await read('display', 'remote', 'unchecked')).not.toHaveProperty('desktopClick')
    expect(await read('button', 'local', 'blocked')).not.toHaveProperty('desktopClick')
    expect(await read('action', 'local', 'unchecked')).not.toHaveProperty('desktopClick')
    expect(await read('other')).not.toHaveProperty('desktopClick')
    expect(await read('action', 'remote')).not.toHaveProperty('desktopClick')
  })

  it('distinguishes the normal stale response from an unsuccessful report', async () => {
    const fresh = async () => response({ accepted: true })
    const stale = async () =>
      response({
        accepted: false,
        reason: 'stale',
        stream: 'reconnect',
        diagnostics: { access: 'local', native: 'ready' },
      })
    const full = async () => response({ accepted: false, reason: 'capacity' })
    expect(await postPageReport(report, { fetchImpl: fresh })).toEqual({
      status: 'accepted',
      reconnect: false,
    })
    expect(await postPageReport(report, { fetchImpl: stale })).toEqual({
      status: 'stale',
      reconnect: true,
    })
    expect(await postPageReport(report, { fetchImpl: full })).toEqual(unconfirmed)
  })

  it.each([
    { hostBrowserDisabled: 'true' },
    { hostBrowserDisabled: null },
    { stream: 'disconnected' },
    { reason: 'stale' },
  ])('does not authorize Desktop warm-up with invalid report controls: %o', async (fields) => {
    const fetchImpl = async () => response({ accepted: true, ...fields })
    expect(await postPageReport({ ...report, runtime: 'desktop' }, { fetchImpl })).toEqual(
      unconfirmed,
    )
  })

  it.each([
    { access: 'other', native: 'ready' },
    { access: 'remote', native: 'other' },
    { access: 'remote' },
  ])('ignores unrecognized diagnostics without discarding an accepted response', async (body) => {
    expect(
      await postPageReport(report, {
        fetchImpl: async () => response({ accepted: true, diagnostics: body }),
      }),
    ).toEqual({ status: 'accepted', reconnect: false })
  })

  it('ignores unrecognized focus defaults without losing valid pipeline diagnostics', async () => {
    const fetchImpl = async () =>
      response({
        accepted: true,
        diagnostics: { access: 'remote', native: 'blocked', defaultFocusGateEnabled: 'false' },
      })
    expect(await postPageReport(report, { fetchImpl })).toEqual({
      status: 'accepted',
      reconnect: false,
      diagnostics: { access: 'remote', native: 'blocked' },
    })
  })

  it.each([401, 403])(
    'separates explicit %i revocation from transient report failures',
    async (status) => {
      const fetchImpl = async () => response({ accepted: true }, status)
      expect(await postPageReport(report, { fetchImpl })).toEqual({
        status: 'denied',
        reconnect: false,
      })
      expect(await postPageReport(report, { fetchImpl, keepalive: true })).toEqual(unconfirmed)
    },
  )

  it('does not reconnect on failed or unreadable answers or an unknown acknowledgement', async () => {
    const failed = async () => response({ stream: 'reconnect' }, 500)
    const garbage = async () => new Response('nope', { status: 200 })
    const unknown = async () => response({ stream: 'reconnect' })
    const thrown = async () => {
      throw new Error('offline')
    }
    for (const fetchImpl of [failed, garbage, unknown, thrown]) {
      expect(await postPageReport(report, { fetchImpl })).toEqual(unconfirmed)
    }
  })

  it('does not read the body or allocate a timeout for an unload report', async () => {
    const json = vi.fn(async () => ({ accepted: true, stream: 'reconnect' }))
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      const answer = response({ accepted: true, stream: 'reconnect' })
      return Object.assign(answer, { json })
    })
    expect(await postPageReport(report, { fetchImpl, keepalive: true })).toEqual(unconfirmed)
    const init = fetchImpl.mock.calls[0]?.[1]
    expect(init?.keepalive).toBe(true)
    expect(init?.redirect).toBe('error')
    expect(init?.signal).toBeUndefined()
    expect(json).not.toHaveBeenCalled()
  })
})
