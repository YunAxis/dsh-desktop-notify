// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { confirmChatGptRelogin } from '../../src/client/chatgpt-relogin.ts'
import { CLIENT_HEADER, CLIENT_HEADER_VALUE } from '../../src/shared/contract.ts'

const CHECK = { checkId: 'q_0123456789abcdef' }
const PAGE_ID = 'p_0123456789abcdef'
const STATUS_PATH = '/_dsh/dsh-chatgpt-sub/getCodexBridgeStatus'
const REPORT_PATH = '/dnotify/chatgpt-relogin-report'
const TERMINAL = {
  ok: false,
  bound: false,
  oauthInFlight: false,
  lastSyncAt: 1_700_000_000_000,
  error: { code: 'token.refresh-terminal' },
}
const BOUND = { ...TERMINAL, ok: true, bound: true, error: null }
const INITIAL = { ...BOUND, ok: false, lastSyncAt: null }
const TRANSIENT = { ...BOUND, ok: false, error: { code: 'token.refresh-failed' } }
const REQUEST_OPTIONS = {
  mode: 'same-origin',
  credentials: 'same-origin',
  redirect: 'error',
  cache: 'no-store',
  referrerPolicy: 'origin',
  signal: expect.any(AbortSignal),
}

function snapshots(...values: unknown[]) {
  const fetchImpl = vi.fn<typeof fetch>()
  for (const value of values) fetchImpl.mockResolvedValueOnce(Response.json(value))
  return fetchImpl
}

function run(fetchImpl: typeof fetch, signal = new AbortController().signal): Promise<void> {
  return confirmChatGptRelogin(CHECK, PAGE_ID, signal, fetchImpl)
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('confirmChatGptRelogin', () => {
  it.each(['token.refresh-terminal', 'state.no-login'])(
    'reports only the allowlisted code %s and dedupe fields',
    async (code) => {
      const fetchImpl = snapshots({
        ...TERMINAL,
        account: { email: 'masked@example.invalid', plan: 'example' },
        accessToken: 'not-an-actual-token',
        error: { code, message: 'diagnostic must stay local', params: { extra: 'context' } },
        sessionId: 'private-context',
      }).mockResolvedValueOnce(new Response(null, { status: 204 }))
      vi.stubGlobal('fetch', fetchImpl)
      const challenge = { ...CHECK, extra: 'ignored' }

      await confirmChatGptRelogin(challenge, PAGE_ID, new AbortController().signal)

      expect(fetchImpl.mock.calls).toEqual([
        [STATUS_PATH, { ...REQUEST_OPTIONS, method: 'GET' }],
        [
          REPORT_PATH,
          {
            ...REQUEST_OPTIONS,
            method: 'POST',
            headers: { 'content-type': 'application/json', [CLIENT_HEADER]: CLIENT_HEADER_VALUE },
            body: JSON.stringify({
              ...CHECK,
              pageId: PAGE_ID,
              code,
              lastSyncAt: TERMINAL.lastSyncAt,
            }),
          },
        ],
      ])
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it.each([
    ['healthy', BOUND],
    ['first-sync', INITIAL],
    ['transient', TRANSIENT],
  ])('rechecks one still-bound %s predecessor after 1.25 seconds', async (_, predecessor) => {
    const fetchImpl = snapshots(predecessor, TERMINAL)
    const pending = run(fetchImpl)

    await vi.advanceTimersByTimeAsync(1_249)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await pending

    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      STATUS_PATH,
      STATUS_PATH,
      REPORT_PATH,
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not poll or report a transient failure that persists', async () => {
    const fetchImpl = snapshots(TRANSIENT, TRANSIENT)
    const pending = run(fetchImpl)
    await vi.advanceTimersByTimeAsync(60_000)
    await pending

    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([STATUS_PATH, STATUS_PATH])
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['no object', null],
    ['missing error', { ...BOUND, error: undefined }],
    ['malformed error', { ...TRANSIENT, error: ['token.refresh-failed'] }],
    ['successful status with terminal code', { ...TERMINAL, ok: true }],
    ['nonboolean success flag', { ...TERMINAL, ok: 0 }],
    ['still bound with terminal code', { ...TERMINAL, bound: true }],
    ['missing bound flag', { ...TERMINAL, bound: undefined }],
    ['OAuth in flight', { ...TERMINAL, oauthInFlight: true }],
    ['missing OAuth flag', { ...TERMINAL, oauthInFlight: undefined }],
    ['explicit unbind', { ...TERMINAL, error: { code: 'unbind.done' } }],
    ['explicit unbind despite the bound flag', { ...TRANSIENT, error: { code: 'unbind.done' } }],
    ['initial unbound state', { ...TERMINAL, error: { code: 'state.unbound' } }],
    ['OAuth error', { ...TRANSIENT, error: { code: 'oauth.cancelled' } }],
    ['different auth error', { ...TERMINAL, error: { code: 'token.plan-usage-missing' } }],
    ['transient code with a cleared bound flag', { ...TRANSIENT, bound: false }],
    ['lookalike terminal code', { ...TERMINAL, error: { code: 'token.refresh-terminal ' } }],
    ['terminal code outside error.code', { ...TERMINAL, code: 'state.no-login', error: null }],
  ])('fails closed for %s without a report or delayed retry', async (_, status) => {
    const fetchImpl = snapshots(status)
    const pending = run(fetchImpl)
    await vi.advanceTimersByTimeAsync(10_000)
    await pending
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1700000000000'])(
    'requires a positive safe-integer timestamp, not %s',
    async (lastSyncAt) => {
      const fetchImpl = snapshots({ ...TERMINAL, lastSyncAt })
      const pending = run(fetchImpl)
      await vi.advanceTimersByTimeAsync(10_000)
      await pending
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    },
  )

  it.each([206, 302, 401, 403, 404, 429, 500])(
    'does not parse or retry HTTP %i even if the payload looks terminal',
    async (status) => {
      const response = Response.json(TERMINAL, { status })
      const readJson = vi.spyOn(response, 'json')
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
      const pending = run(fetchImpl)
      await vi.advanceTimersByTimeAsync(10_000)
      await pending
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      expect(readJson).not.toHaveBeenCalled()
    },
  )

  it('rejects a JSON-looking terminal response served as HTML', async () => {
    const response = new Response(JSON.stringify(TERMINAL), {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })
    const readJson = vi.spyOn(response, 'json')
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    await run(fetchImpl)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(readJson).not.toHaveBeenCalled()
  })

  it('accepts application/json with case differences and a charset parameter', async () => {
    const response = Response.json(TERMINAL, {
      headers: { 'content-type': 'Application/JSON; Charset=UTF-8' },
    })
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    await run(fetchImpl)
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([STATUS_PATH, REPORT_PATH])
  })

  it('ignores malformed JSON and fetch failures', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('invalid JSON', { headers: { 'content-type': 'application/json' } }),
      )
      .mockRejectedValueOnce(new Error('offline'))
    await run(fetchImpl)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await run(fetchImpl)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not start after stream disposal', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    await run(fetchImpl, AbortSignal.abort())
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels a pending status request on stream disposal', async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}))
    const lifetime = new AbortController()
    const pending = run(fetchImpl, lifetime.signal)
    lifetime.abort()
    await pending
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels the delayed retry on stream disposal', async () => {
    const fetchImpl = snapshots(BOUND, TERMINAL)
    const lifetime = new AbortController()
    const pending = run(fetchImpl, lifetime.signal)
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)
    lifetime.abort()
    await pending
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('caps status body reading at 1.5 seconds and drops a late terminal result', async () => {
    let finishBody: (body: unknown) => void = () => {}
    const body = new Promise<unknown>((resolve) => {
      finishBody = resolve
    })
    const response = Response.json(TERMINAL)
    const readJson = vi.spyOn(response, 'json').mockReturnValue(body)
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(response)
    const pending = run(fetchImpl)
    const requestSignal = fetchImpl.mock.calls[0]?.[1]?.signal

    await vi.advanceTimersByTimeAsync(1_499)
    expect(readJson).toHaveBeenCalledOnce()
    expect(requestSignal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(requestSignal?.aborted).toBe(true)
    finishBody(TERMINAL)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['stream disposal', 'timeout'] as const)(
    'cancels the single POST on %s without retrying',
    async (reason) => {
      const fetchImpl = snapshots(TERMINAL).mockImplementationOnce(
        () => new Promise<Response>(() => {}),
      )
      const lifetime = new AbortController()
      const pending = run(fetchImpl, lifetime.signal)
      await vi.advanceTimersByTimeAsync(1_499)
      const requestSignal = fetchImpl.mock.calls[1]?.[1]?.signal
      expect(requestSignal?.aborted).toBe(false)

      if (reason === 'stream disposal') lifetime.abort()
      else await vi.advanceTimersByTimeAsync(1)
      await pending

      expect(requestSignal?.aborted).toBe(true)
      expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([STATUS_PATH, REPORT_PATH])
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('does not retry a rejected POST', async () => {
    const fetchImpl = snapshots(TERMINAL).mockRejectedValueOnce(new Error('offline'))
    await run(fetchImpl)
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([STATUS_PATH, REPORT_PATH])
    expect(vi.getTimerCount()).toBe(0)
  })
})
