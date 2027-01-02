// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDesktopActions, createDesktopWake } from '../../src/host/desktop-actions.ts'
import { redactValue } from '../../src/host/logger.ts'
import { desktopActionPort } from '../../src/host/native/win32-toast-activation.ts'
import { createTokenService } from '../../src/host/token.ts'

const origin = 'http://127.0.0.1:31234'
const target = { kind: 'session', sessionId: 'private-session' } as const

function fixture() {
  const token = createTokenService({ secret: new Uint8Array(32), audience: origin })
  const actions = createDesktopActions(token)
  const issue = () => {
    const uri = actions.issue(origin, target)
    if (uri === null) throw new Error('missing ticket')
    return { uri, ticket: uri.slice(uri.indexOf('?t=') + 3) }
  }
  return { actions, issue, token }
}

afterEach(() => vi.useRealTimers())

describe('opaque Desktop actions', () => {
  it('pins the port, conceals the target and preserves the signed expiry', () => {
    vi.useFakeTimers()
    const { issue, actions, token } = fixture()
    const { uri, ticket } = issue()
    expect(desktopActionPort(uri, origin)).toBe(31234)
    expect(desktopActionPort(uri, 'http://127.0.0.1:31235')).toBeNull()
    expect(desktopActionPort(`${uri}&extra=1`, origin)).toBeNull()
    expect(uri).not.toContain(target.sessionId)
    expect(uri).not.toContain('ddn1.')
    expect(redactValue(`action ${ticket}`)).toBe('action [redacted]')
    const signed = actions.lookup(ticket) ?? ''
    expect(token.verify(signed)).toMatchObject({
      ok: true,
      target,
      claims: { purpose: 'windows-desktop' },
    })
    vi.advanceTimersByTime(24 * 60 * 60 * 1000)
    expect(token.consume(signed)).toMatchObject({ ok: false, reason: 'token-expired' })
  })

  it('rejects non-forwardable origins before signing', () => {
    const { actions, token } = fixture()
    const sign = vi.spyOn(token, 'issue')
    for (const invalid of [
      'http://127.0.0.1:31235',
      'http://127.0.0.1:80',
      'http://127.0.0.1:65536',
      'http://127.0.0.1:01',
      'http://example.invalid:31234',
      'https://127.0.0.1:31234',
      `${origin}/path`,
    ])
      expect(actions.issue(invalid, target)).toBeNull()
    expect(sign).not.toHaveBeenCalled()
  })

  it('limits tickets to one mount and evicts only the oldest at capacity', () => {
    const { actions, issue, token } = fixture()
    const first = issue()
    const next = issue()
    for (let i = 2; i < 256; i++) issue()
    expect(actions.lookup(first.ticket)).toBeDefined()
    const last = issue()
    expect(actions.lookup(first.ticket)).toBeUndefined()
    expect(actions.lookup(next.ticket)).toBeDefined()
    expect(createDesktopActions(token).lookup(next.ticket)).toBeUndefined()
    actions.forget(next.uri)
    expect(actions.lookup(next.ticket)).toBeUndefined()
    expect(actions.lookup(last.ticket)).toBeDefined()
    actions.clear()
    expect(actions.lookup(last.ticket)).toBeUndefined()
  })
})

describe('Desktop renderer readiness', () => {
  it('shares one deadline and never re-arms after disposal', async () => {
    vi.useFakeTimers()
    const wake = createDesktopWake(() => false)
    const waiting = wake.wait()
    expect(wake.wait()).toBe(waiting)
    wake.changed()
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(3000)
    await waiting
    expect(vi.getTimerCount()).toBe(0)
    const again = wake.wait()
    wake.dispose()
    await again
    await wake.wait()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels the deadline on registration and skips waiting while connected', async () => {
    vi.useFakeTimers()
    let connected = false
    const wake = createDesktopWake(() => connected)
    const waiting = wake.wait()
    connected = true
    wake.changed()
    await waiting
    await wake.wait()
    expect(vi.getTimerCount()).toBe(0)
  })
})
