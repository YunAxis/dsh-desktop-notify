// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it } from 'vitest'
import { decideLane } from '../../src/domain/lane.ts'
import type { DeliveryPage } from '../../src/domain/page-selection.ts'
import { silenceReason } from '../../src/domain/silence.ts'

const NOW = 1_767_225_600_000

function page(overrides: Partial<DeliveryPage> & { pageId: string }): DeliveryPage {
  return {
    access: 'local',
    focused: false,
    sessionId: 'session-a',
    lastSeenMs: NOW - 1_000,
    streams: 1,
    ...overrides,
  }
}

const focused = page({ pageId: 'p_0000000000000001', focused: true })

describe('decideLane', () => {
  const base = {
    sessionId: 'session-target',
    mode: 'session' as const,
    browser: true,
    pages: [focused],
    now: NOW,
  }

  it('separates identical receiver IDs across access classes with several watchers', () => {
    const local = { ...focused, receiverId: 'shared' }
    const remote = page({ pageId: 'remote', access: 'remote', receiverId: 'shared' })
    const other = page({ pageId: 'watcher', access: 'remote', receiverId: 'other', focused: true })
    const input = { ...base, runtime: 'web' as const, mode: 'tab' as const }
    expect(decideLane({ ...input, pages: [local, other, remote] })).toEqual({
      kind: 'browser',
      pageId: remote.pageId,
    })
    expect(
      decideLane({ ...input, pages: [local, other, { ...remote, receiverId: 'other' }] }).kind,
    ).toBe('silent')
  })

  it('uses the browser lane when a web page is attached', () => {
    expect(decideLane({ ...base, runtime: 'web' })).toEqual({
      kind: 'browser',
      pageId: 'p_0000000000000001',
    })
  })

  it('uses the native lane when browser notifications are disabled', () => {
    expect(decideLane({ ...base, runtime: 'web', browser: false })).toEqual({
      kind: 'native',
      reason: 'browser-disabled',
    })
  })

  it('uses the native lane when no web page is attached', () => {
    expect(decideLane({ ...base, runtime: 'web', pages: [] })).toEqual({
      kind: 'native',
      reason: 'no-page',
    })
  })

  it('never sends a browser notification to a page without permission', () => {
    const blocked = page({
      pageId: 'p_0000000000000002',
      focused: true,
      permission: 'default',
    })
    expect(decideLane({ ...base, runtime: 'web', pages: [blocked] })).toEqual({
      kind: 'native',
      reason: 'permission',
    })
  })

  it('never sends a browser notification to a Firefox page needing compatibility setup', () => {
    const blocked = page({
      pageId: 'p_0000000000000003',
      focused: true,
      browserReady: false,
    })
    expect(decideLane({ ...base, runtime: 'web', pages: [blocked] })).toEqual({
      kind: 'native',
      reason: 'browser-ready',
    })
  })

  it('uses the browser lane on desktop while a page is attached', () => {
    expect(decideLane({ ...base, runtime: 'desktop' })).toEqual({
      kind: 'browser',
      pageId: 'p_0000000000000001',
    })
  })

  it('never sends a desktop notification to a page without permission', () => {
    const blocked = page({
      pageId: 'p_000000000000001a',
      focused: true,
      permission: 'denied',
    })
    expect(decideLane({ ...base, runtime: 'desktop', pages: [blocked] })).toEqual({
      kind: 'native',
      reason: 'permission',
    })
  })

  it('never sends a desktop notification to a page that reported browserReady false', () => {
    const blocked = page({
      pageId: 'p_000000000000001b',
      focused: true,
      browserReady: false,
    })
    expect(decideLane({ ...base, runtime: 'desktop', pages: [blocked] })).toEqual({
      kind: 'native',
      reason: 'browser-ready',
    })
  })

  it('falls back on desktop when the attached page stopped reporting', () => {
    const stale = page({ pageId: 'p_0000000000000009', lastSeenMs: NOW - 11 * 60 * 1000 })
    expect(decideLane({ ...base, runtime: 'desktop', pages: [stale] })).toEqual({
      kind: 'native',
      reason: 'page-idle',
    })
  })

  it('uses the native lane on desktop with no attached page', () => {
    expect(decideLane({ ...base, runtime: 'desktop', pages: [] })).toEqual({
      kind: 'native',
      reason: 'desktop-no-page',
    })
  })

  it('silences the session the user is reading', () => {
    expect(decideLane({ ...base, runtime: 'web', sessionId: 'session-a' })).toEqual({
      kind: 'silent',
      reason: 'watching-session',
    })
  })

  it('does not silence another session in session mode', () => {
    expect(decideLane({ ...base, runtime: 'web', sessionId: 'session-b' })).toEqual({
      kind: 'browser',
      pageId: 'p_0000000000000001',
    })
  })

  it('silences every session in tab mode', () => {
    expect(decideLane({ ...base, runtime: 'web', mode: 'tab', sessionId: 'session-b' })).toEqual({
      kind: 'silent',
      reason: 'watching-tab',
    })
  })

  it('delivers once to another browser instead of letting the focused one mute it', () => {
    const watching = { ...focused, receiverId: 'r_first' }
    const other = page({ pageId: 'p_other', receiverId: 'r_second' })
    for (const mode of ['session', 'tab'] as const) {
      expect(
        decideLane({
          ...base,
          runtime: 'web',
          mode,
          sessionId: 'session-a',
          pages: [watching, other],
        }),
      ).toEqual({ kind: 'browser', pageId: other.pageId })
    }
  })

  it('lets a focused tab mute another tab of only the same browser profile', () => {
    const watching = { ...focused, receiverId: 'r_first', permission: 'default' as const }
    const sibling = page({ pageId: 'p_sibling', receiverId: 'r_first', permission: 'granted' })
    expect(
      decideLane({ ...base, runtime: 'web', sessionId: 'session-a', pages: [watching, sibling] }),
    ).toEqual({ kind: 'silent', reason: 'watching-session' })
  })

  it('lets a qualified local browser receive without handing remote failures to native', () => {
    const lan = {
      ...focused,
      access: 'remote' as const,
      receiverId: 'r_lan',
      permission: 'insecure' as const,
    }
    const web = page({ pageId: 'p_web', receiverId: 'r_web', permission: 'granted' })
    expect(decideLane({ ...base, runtime: 'web', mode: 'tab', pages: [lan, web] })).toEqual({
      kind: 'browser',
      pageId: web.pageId,
    })
    expect(decideLane({ ...base, runtime: 'web', mode: 'tab', pages: [lan] })).toEqual({
      kind: 'blocked',
      reason: 'remote-native-blocked',
      cause: 'insecure-context',
    })
    expect(
      decideLane({ ...base, runtime: 'web', mode: 'tab', browser: false, pages: [lan, web] }),
    ).toEqual({
      kind: 'blocked',
      reason: 'remote-native-blocked',
      cause: 'browser-disabled',
    })
  })

  it.each(['denied', 'insecure', 'granted'] as const)(
    'blocks native with an unready remote page (%s), including mixed access',
    (permission) => {
      const remote = page({ pageId: 'p_remote', access: 'remote', permission, browserReady: false })
      const local = page({ pageId: 'p_local', access: 'local', permission: 'denied' })
      for (const pages of [[remote], [remote, local]]) {
        expect(decideLane({ ...base, runtime: 'web', pages })).toMatchObject({
          kind: 'blocked',
          reason: 'remote-native-blocked',
        })
      }
    },
  )

  it('does not treat remote expiry, closing tabs, or a remaining local page as native authority', () => {
    const local = page({ pageId: 'p_local', permission: 'denied' })
    for (const pages of [[], [local]]) {
      expect(
        decideLane({ ...base, runtime: 'web', pages, nativeFallbackBlocked: () => true }),
      ).toMatchObject({
        kind: 'blocked',
        reason: 'remote-native-blocked',
      })
    }
  })

  it('does not group local and remote pages by a reported receiver id', () => {
    const local = page({ pageId: 'p_local', receiverId: 'r_shared' })
    const remote = { ...focused, access: 'remote' as const, receiverId: 'r_shared' }
    expect(decideLane({ ...base, runtime: 'web', pages: [remote, local], mode: 'tab' })).toEqual({
      kind: 'browser',
      pageId: local.pageId,
    })
  })

  it('does not pool old clients without a receiver id', () => {
    const other = page({ pageId: 'p_other' })
    expect(decideLane({ ...base, runtime: 'web', mode: 'tab', pages: [focused, other] })).toEqual({
      kind: 'browser',
      pageId: other.pageId,
    })
  })

  it('preserves native Desktop silence only for its local renderer', () => {
    const input = { ...base, runtime: 'desktop' as const, mode: 'tab' as const, browser: false }
    expect(decideLane(input)).toEqual({ kind: 'native', reason: 'browser-disabled' })
    expect(decideLane({ ...input, pages: [{ ...focused, hostDesktop: true }] })).toEqual({
      kind: 'silent',
      reason: 'watching-tab',
    })
  })

  it('honors the current browser opt-out without overriding other receivers', () => {
    const optedOut = { ...focused, browserEnabled: false }
    const other = page({ pageId: 'p_other' })
    const input = { ...base, runtime: 'web' as const }
    expect(decideLane({ ...input, pages: [optedOut, other] })).toEqual({
      kind: 'browser',
      pageId: other.pageId,
    })
    expect(decideLane({ ...input, pages: [optedOut] })).toEqual({
      kind: 'native',
      reason: 'browser-opted-out',
    })
    expect(decideLane({ ...input, pages: [{ ...optedOut, access: 'remote' }] })).toEqual({
      kind: 'blocked',
      reason: 'remote-native-blocked',
      cause: 'browser-opted-out',
    })
  })

  it('ignores focus only for the receiver that disabled its gate', () => {
    const optOut = { ...focused, focusGateEnabled: false }
    const other = page({ pageId: 'p_other', focused: true })
    expect(decideLane({ ...base, runtime: 'web', pages: [optOut, other], mode: 'tab' })).toEqual({
      kind: 'browser',
      pageId: optOut.pageId,
    })
    expect(decideLane({ ...base, runtime: 'web', pages: [other], mode: 'tab' })).toEqual({
      kind: 'silent',
      reason: 'watching-tab',
    })
  })

  it.each(['session', 'tab'] as const)(
    'honors a page-only opt-out inside one receiver in %s mode',
    (mode) => {
      const watcher = { ...focused, receiverId: 'r_shared', sessionId: 'session-target' }
      const other = page({
        pageId: 'p_other',
        receiverId: watcher.receiverId,
        focusGateEnabled: false,
      })
      const input = { ...base, runtime: 'web' as const, mode }
      expect(decideLane({ ...input, pages: [watcher, other] })).toEqual({
        kind: 'browser',
        pageId: 'p_other',
      })
      expect(
        decideLane({ ...input, pages: [watcher, { ...other, focusGateEnabled: true }] }),
      ).toEqual({
        kind: 'silent',
        reason: mode === 'tab' ? 'watching-tab' : 'watching-session',
      })
    },
  )

  it('does not read deployment facts for a browser delivery or browser silence', () => {
    let reads = 0
    const nativeFallbackBlocked = () => {
      reads += 1
      return true
    }
    const input = { ...base, runtime: 'web' as const, nativeFallbackBlocked }
    expect(decideLane({ ...input, mode: 'never' }).kind).toBe('browser')
    expect(decideLane({ ...input, mode: 'tab' }).kind).toBe('silent')
    expect(reads).toBe(0)
    expect(decideLane({ ...input, pages: [] }).kind).toBe('blocked')
    expect(reads).toBe(1)
  })

  it('never silences in never mode', () => {
    expect(decideLane({ ...base, runtime: 'web', mode: 'never' })).toEqual({
      kind: 'browser',
      pageId: 'p_0000000000000001',
    })
  })

  it('refuses to deliver to a page without a stream or with a stale report', () => {
    const detached = page({ pageId: 'p_0000000000000002', streams: 0 })
    const stale = page({ pageId: 'p_0000000000000003', lastSeenMs: NOW - 11 * 60 * 1000 })
    expect(decideLane({ ...base, runtime: 'web', pages: [detached] })).toEqual({
      kind: 'native',
      reason: 'no-page',
    })
    expect(decideLane({ ...base, runtime: 'web', pages: [stale] })).toEqual({
      kind: 'native',
      reason: 'page-idle',
    })
  })

  it('keeps delivering to a beat-refreshed page that nobody touched', () => {
    const beatOnly = page({
      pageId: 'p_0000000000000007',
      lastSeenMs: NOW,
      attentionMs: NOW - 5 * 60 * 1000,
    })
    expect(
      decideLane({ ...base, runtime: 'web', sessionId: 'session-b', pages: [beatOnly] }),
    ).toEqual({ kind: 'browser', pageId: 'p_0000000000000007' })
  })

  it('produces exactly one lane kind for every input combination', () => {
    const runtimes = ['web', 'desktop'] as const
    const modes = ['session', 'tab', 'never'] as const
    const pages: readonly (readonly DeliveryPage[])[] = [
      [],
      [focused],
      [focused, page({ pageId: 'p_0000000000000004' })],
    ]
    for (const runtime of runtimes) {
      for (const mode of modes) {
        for (const snapshot of pages) {
          for (const sessionId of ['session-a', 'session-b', null]) {
            const lane = decideLane({
              runtime,
              mode,
              browser: true,
              pages: snapshot,
              sessionId,
              now: NOW,
            })
            expect(['browser', 'native', 'silent']).toContain(lane.kind)
            if (lane.kind === 'browser') expect(lane.pageId).toMatch(/^p_/)
          }
        }
      }
    }
  })
})

describe('silenceReason', () => {
  it('does not silence a notification without a session in session mode', () => {
    expect(
      silenceReason({ mode: 'session', sessionId: null, pages: [focused], now: NOW }),
    ).toBeNull()
  })

  it('does not treat a stale focused report as attention', () => {
    const stale = page({
      pageId: 'p_0000000000000005',
      focused: true,
      lastSeenMs: NOW - 2 * 60 * 1000 - 1,
    })
    expect(silenceReason({ mode: 'tab', sessionId: null, pages: [stale], now: NOW })).toBeNull()
  })

  it('does not treat a liveness beat as attention', () => {
    const beatOnly = page({
      pageId: 'p_0000000000000008',
      focused: true,
      lastSeenMs: NOW,
      attentionMs: NOW - 2 * 60 * 1000 - 1,
    })
    expect(silenceReason({ mode: 'tab', sessionId: null, pages: [beatOnly], now: NOW })).toBeNull()
  })

  it('does not silence for an unfocused page', () => {
    const unfocused = page({ pageId: 'p_0000000000000006', focused: false })
    expect(silenceReason({ mode: 'tab', sessionId: null, pages: [unfocused], now: NOW })).toBeNull()
  })
})
