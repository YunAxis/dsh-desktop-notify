// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import type { Activator } from '../../src/host/activator.ts'
import type { LoggerLike } from '../../src/host/dsh.ts'
import { createNativeActivation } from '../../src/host/native-activation.ts'
import { createTokenService } from '../../src/host/token.ts'
import type { ClickId } from '../../src/shared/ids.ts'

const NOW = 1_767_225_600_000
const ORIGIN = 'http://127.0.0.1:3080'
const CLICK_ID = 'c_0123456789abcdef' as ClickId

const logger: LoggerLike = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

function tokenService() {
  return createTokenService({
    secret: new Uint8Array(32).fill(4),
    audience: ORIGIN,
    now: () => NOW,
    random: (bytes) => new Uint8Array(bytes).fill(3),
  })
}

function setup() {
  const token = tokenService()
  let outcome: Awaited<ReturnType<Activator['activate']>> = {
    kind: 'opened',
    clickId: CLICK_ID,
    url: 'https://example.com/',
  }
  const activate = vi.fn(async () => outcome)
  const recordClick = vi.fn()
  const activator: Activator = {
    activate: activate as unknown as Activator['activate'],
  }
  const handler = createNativeActivation({
    token,
    activator,
    log: logger,
    recordClick,
    now: () => NOW,
  })
  return {
    token,
    activate,
    handler,
    recordClick,
    setOutcome: (next: Awaited<ReturnType<Activator['activate']>>) => {
      outcome = next
    },
  }
}

function activationUrl(raw: string): string {
  return `${ORIGIN}/dnotify/activate?t=${encodeURIComponent(raw)}`
}

describe('createNativeActivation', () => {
  it('checks the exact action origin, path, single query and platform before reservation', async () => {
    const test = setup()
    const raw = test.token.issue({ kind: 'session', sessionId: 's' }, NOW, 'linux-web')
    const url = activationUrl(raw)
    for (const invalid of [
      url.replace(ORIGIN, 'https://example.org'),
      url.replace('activate', 'click'),
      `${url}&t=extra`,
      `${url}#other`,
      url.replace('127.0.0.1', 'x@127.0.0.1'),
    ]) {
      await test.handler(invalid)
    }
    for (const purpose of ['windows-web', 'windows-desktop', 'linux-desktop'] as const) {
      await test.handler(activationUrl(test.token.issue({ kind: 'none' }, NOW, purpose)))
    }
    expect(test.activate).not.toHaveBeenCalled()
    await test.handler(url)
    expect(test.activate).toHaveBeenCalledOnce()
  })

  it('verifies the token and runs the shared activator', async () => {
    const test = setup()
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    await expect(test.handler(activationUrl(raw))).resolves.toBe(false)
    expect(test.activate).toHaveBeenCalledWith(
      { kind: 'session', sessionId: 'session-a' },
      'protocol',
    )
    expect(test.recordClick).toHaveBeenCalledWith({
      clickId: CLICK_ID,
      entry: 'protocol',
      result: 'navigated',
      targetKind: 'session',
      pageId: null,
      atMs: NOW,
    })
  })

  it('records a successful SSE write without claiming a UI confirmation', async () => {
    const test = setup()
    test.setOutcome({ kind: 'delivered', clickId: CLICK_ID, focused: true, pageId: 'renderer' })
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    await test.handler(activationUrl(raw))
    expect(test.recordClick).toHaveBeenCalledWith(expect.objectContaining({ result: 'dispatched' }))
  })

  it('records a window-only activation as focused', async () => {
    const test = setup()
    test.setOutcome({ kind: 'focused', clickId: CLICK_ID })
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    await expect(test.handler(activationUrl(raw))).resolves.toBe(false)
    expect(test.recordClick).toHaveBeenCalledWith({
      clickId: CLICK_ID,
      entry: 'protocol',
      result: 'focused',
      targetKind: 'session',
      pageId: null,
      atMs: NOW,
    })
  })

  it('reports a retryable failure and returns the reservation', async () => {
    const test = setup()
    test.setOutcome({
      kind: 'failed',
      clickId: CLICK_ID,
      reason: 'not-ready',
      effective: false,
    })
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    await expect(test.handler(activationUrl(raw))).resolves.toBe(true)
    await expect(test.handler(activationUrl(raw))).resolves.toBe(true)
    expect(test.activate).toHaveBeenCalledTimes(2)
  })

  it('does not offer a retry after the activation had an effect', async () => {
    const test = setup()
    test.setOutcome({
      kind: 'failed',
      clickId: CLICK_ID,
      reason: 'not-ready',
      effective: true,
    })
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    await expect(test.handler(activationUrl(raw))).resolves.toBe(false)
    await expect(test.handler(activationUrl(raw))).resolves.toBe(false)
    expect(test.activate).toHaveBeenCalledTimes(1)
  })

  it('ignores malformed URLs, foreign schemes, and missing tokens', async () => {
    const test = setup()
    await test.handler('not a url')
    await test.handler('file:///tmp/x?t=ddn1.a.b')
    await test.handler(`${ORIGIN}/dnotify/activate`)
    expect(test.activate).not.toHaveBeenCalled()
  })

  it('ignores a tampered or expired token', async () => {
    const test = setup()
    const tampered = test.token.issue({ kind: 'none' }).replace(/.$/, 'A')
    await test.handler(`${ORIGIN}/dnotify/activate?t=${encodeURIComponent(tampered)}`)
    const expired = createTokenService({
      secret: new Uint8Array(32).fill(4),
      audience: ORIGIN,
      ttlMs: 1,
      now: () => NOW,
    }).issue({ kind: 'none' })
    await test.handler(`${ORIGIN}/dnotify/activate?t=${encodeURIComponent(expired)}`)
    expect(test.activate).not.toHaveBeenCalled()
  })

  it('does not offer a retry when the activation throws', async () => {
    const test = setup()
    test.activate.mockRejectedValueOnce(new Error('boom'))
    const raw = test.token.issue({ kind: 'session', sessionId: 'session-a' })
    await expect(test.handler(activationUrl(raw))).resolves.toBe(false)
    await expect(test.handler(activationUrl(raw))).resolves.toBe(false)
    expect(test.activate).toHaveBeenCalledTimes(1)
  })
})
