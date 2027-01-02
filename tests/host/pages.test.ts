// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it } from 'vitest'
import { currentRuntime } from '../../src/host/desktop.ts'
import { PageRegistry, parsePageId } from '../../src/host/page-registry.ts'
import { makePageId, type PageId } from '../../src/shared/ids.ts'

const BASE = 1_767_225_600_000

function clock(start = BASE) {
  let value = start
  return {
    now: () => value,
    advance(ms: number) {
      value += ms
    },
  }
}

function id(n: number): PageId {
  return makePageId(() => n / 256)
}

const pageA = id(1)
const pageB = id(2)
const pageC = id(3)

function report(seq: number, overrides: Partial<Parameters<PageRegistry['report']>[1]> = {}) {
  return {
    seq,
    focused: false,
    visibility: 'hidden' as const,
    sessionId: null,
    path: '/',
    runtime: 'web' as const,
    ...overrides,
  }
}

describe('PageRegistry', () => {
  it('accepts a first report and rejects a non-increasing sequence', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    expect(registry.report(pageA, report(1))).toEqual({ accepted: true, inconsistent: false })
    expect(registry.report(pageA, report(1))).toEqual({ accepted: false, reason: 'stale' })
    expect(registry.report(pageA, report(0))).toEqual({ accepted: false, reason: 'stale' })
    expect(registry.report(pageA, report(2))).toEqual({ accepted: true, inconsistent: false })
    expect(registry.get(pageA)?.seq).toBe(2)
  })

  it('normalizes contradictory focus and records the inconsistency', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    expect(registry.report(pageA, report(1, { focused: true, visibility: 'hidden' }))).toEqual({
      accepted: true,
      inconsistent: true,
    })
    expect(registry.get(pageA)?.focused).toBe(false)
  })

  it('tracks streams per page and keeps zero as the floor', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    expect(registry.attach(pageA)).toBe(true)
    expect(registry.attach(pageA)).toBe(true)
    expect(registry.get(pageA)?.streams).toBe(2)
    registry.detach(pageA)
    registry.detach(pageA)
    registry.detach(pageA)
    expect(registry.get(pageA)?.streams).toBe(0)
  })

  it('evicts the least recent unattached page when full', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now, maxPages: 2 })
    registry.report(pageA, report(1))
    times.advance(1)
    registry.report(pageB, report(1))
    times.advance(1)
    expect(registry.report(pageC, report(1))).toEqual({ accepted: true, inconsistent: false })
    expect(registry.get(pageA)).toBeUndefined()
    expect(registry.get(pageB)).toBeDefined()
    expect(registry.get(pageC)).toBeDefined()
  })

  it('keeps fresh pages and invalidates the delivery projection when pruning makes room', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now, maxPages: 4, idleMs: 100 })
    registry.report(pageA, report(1))
    registry.report(pageB, report(1))
    registry.attach(pageC)
    times.advance(100)
    const fresh = id(4)
    registry.report(fresh, report(1))
    const cached = registry.deliveryPages()
    times.advance(1)

    const incoming = id(5)
    expect(registry.report(incoming, report(1)).accepted).toBe(true)
    expect(registry.deliveryPages()).not.toBe(cached)
    expect(registry.snapshot().map((page) => page.pageId)).toEqual([pageC, fresh, incoming])
  })

  it('never evicts a live page and refuses the new one when all are live', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now, maxPages: 2 })
    registry.attach(pageA)
    registry.attach(pageB)
    expect(registry.attach(pageC)).toBe(false)
    expect(registry.report(pageC, report(1))).toEqual({ accepted: false, reason: 'capacity' })
    expect(registry.get(pageA)?.streams).toBe(1)
    expect(registry.get(pageB)?.streams).toBe(1)
  })

  it('prunes only disconnected pages past the idle window', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    registry.attach(pageA)
    registry.report(pageB, report(1))
    times.advance(11 * 60 * 1000)
    expect(registry.prune()).toBe(1)
    expect(registry.get(pageA)).toBeDefined()
    expect(registry.get(pageB)).toBeUndefined()
  })

  it('accepts a report that follows the SSE placeholder', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    registry.attach(pageA)
    expect(registry.report(pageA, report(1, { runtime: 'desktop' }))).toEqual({
      accepted: true,
      inconsistent: false,
    })
    expect(registry.get(pageA)?.runtime).toBe('desktop')
    expect(registry.get(pageA)?.streams).toBe(1)
  })

  it('exposes a focused-first delivery snapshot', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    registry.attach(pageA)
    registry.attach(pageB)
    registry.report(pageA, report(1, { focused: true, visibility: 'visible', sessionId: 's-a' }))
    registry.report(pageB, report(1, { focused: false, visibility: 'visible' }))
    expect(registry.bestPage()?.pageId).toBe(pageA)
    expect(registry.snapshot().map((page) => page.pageId)).toEqual([pageA, pageB])
  })

  it('keeps newer permission state and receiver grouping separate from stale focus', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    const receiverId = `r_${'c3'.repeat(16)}`
    registry.report(pageA, report(2, { receiverId, permission: 'insecure', beat: true }))
    registry.report(
      pageA,
      report(1, { permission: 'granted', focused: true, visibility: 'visible' }),
    )
    registry.report(pageB, report(1, { permission: 'granted' }))
    expect(registry.deliveryPages()).toMatchObject([
      { pageId: pageA, receiverId, permission: 'insecure', focused: false, attentionMs: null },
      { pageId: pageB, permission: 'granted' },
    ])
  })

  it('publishes only the latest browser choices and keeps legacy reports enabled', () => {
    const registry = new PageRegistry({ now: clock().now })
    registry.attach(pageA)
    registry.report(pageA, report(1))
    expect(registry.bestPage()?.pageId).toBe(pageA)
    registry.report(
      pageA,
      report(3, { browserEnabled: false, focusGateEnabled: false, beat: true }),
    )
    expect(registry.report(pageA, report(2)).accepted).toBe(false)
    expect(registry.bestPage()).toBeUndefined()
    expect(registry.deliveryPages()[0]).toMatchObject({
      browserEnabled: false,
      focusGateEnabled: false,
    })
    registry.report(pageA, report(4, { beat: true }))
    expect(registry.bestPage()).toMatchObject({
      pageId: pageA,
      browserEnabled: true,
      focusGateEnabled: true,
    })
  })

  it('projects a live host default without overwriting explicit focus gate choices', () => {
    let enabled = false
    const registry = new PageRegistry({
      now: clock().now,
      getDefaultFocusGateEnabled: () => enabled,
    })
    registry.attach(pageA)
    expect(registry.get(pageA)?.focusGateEnabled).toBe(false)
    registry.report(pageA, report(1))
    registry.report(pageB, report(1, { focusGateEnabled: true }))
    registry.report(pageC, report(1, { focusGateEnabled: false }))

    const expectGates = (a: boolean, b: boolean, c: boolean) => {
      expect([pageA, pageB, pageC].map((id) => registry.get(id)?.focusGateEnabled)).toEqual([
        a,
        b,
        c,
      ])
      expect(registry.snapshot().map((page) => page.focusGateEnabled)).toEqual([a, b, c])
      expect(registry.deliveryPages().map((page) => page.focusGateEnabled)).toEqual([a, b, c])
    }
    expectGates(false, true, false)
    enabled = true
    expectGates(true, true, false)
    expect(registry.report(pageC, report(1)).accepted).toBe(false)
    expectGates(true, true, false)
    registry.report(pageC, report(2))
    expectGates(true, true, true)
    enabled = false
    expectGates(false, true, false)
  })

  it('recognizes a Desktop renderer only with local transport', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    const desktop = report(1, { runtime: 'desktop' })
    registry.attach(pageA)
    registry.report(pageA, desktop)
    expect(currentRuntime(registry)).toBe('web')
    registry.attach(pageB, true)
    registry.report(pageB, desktop, true)
    times.advance(1)
    registry.attach(pageC)
    registry.report(pageC, report(1))
    expect(currentRuntime(registry)).toBe('desktop')
    expect(registry.nativeDesktopPages().map((page) => page.pageId)).toEqual([pageB])
    registry.detach(pageB)
    expect(currentRuntime(registry)).toBe('web')
  })

  it('does not upgrade remote locality with a later report or forget remote access on pruning', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    const desktop = report(1, { runtime: 'desktop' })
    registry.attach(pageA, false)
    registry.report(pageA, desktop, true)
    expect(registry.get(pageA)).toMatchObject({ access: 'remote', hostDesktop: false })
    registry.detach(pageA)
    times.advance(11 * 60 * 1000)
    expect(registry.prune()).toBe(1)
    expect(registry.remoteObserved).toBe(true)
    registry.report(pageB, desktop, true)
    registry.attach(pageB, true)
    expect(registry.get(pageB)).toMatchObject({ access: 'local', hostDesktop: true })
    registry.attach(pageB, false)
    expect(registry.get(pageB)).toMatchObject({ access: 'remote', hostDesktop: false })
  })

  it('refreshes presence on a beat without claiming attention', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    registry.attach(pageA)
    registry.report(pageA, report(1))
    times.advance(5 * 60 * 1000)
    registry.report(pageA, report(2, { beat: true }))
    // Presence moved, attention did not: the page is alive but unattended.
    expect(registry.get(pageA)?.lastSeenMs).toBe(times.now())
    expect(registry.get(pageA)?.attentionMs).toBe(BASE)
    expect(registry.deliveryPages()[0]?.attentionMs).toBe(BASE)
  })

  it('discards future attention on a heartbeat after the host clock moves back', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    registry.attach(pageA)
    registry.report(pageA, report(1, { focused: true, visibility: 'visible' }))
    times.advance(-3_600_000)
    registry.report(pageA, report(2, { focused: true, visibility: 'visible', beat: true }))
    expect(registry.get(pageA)?.attentionMs).toBeNull()
    expect(registry.bestPage()?.pageId).toBe(pageA)
  })

  it('keeps a first-report beat out of attention', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    registry.report(pageA, report(1, { beat: true }))
    expect(registry.get(pageA)?.lastSeenMs).toBe(BASE)
    expect(registry.get(pageA)?.attentionMs).toBeNull()
    // Only a real report opens the silence window.
    times.advance(1_000)
    registry.report(pageA, report(2))
    expect(registry.get(pageA)?.attentionMs).toBe(times.now())
  })

  it('does not grant attention when the stream arrives before the report', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    registry.attach(pageA)
    expect(registry.get(pageA)?.attentionMs).toBeNull()
    times.advance(1_000)
    registry.report(pageA, report(1))
    expect(registry.get(pageA)?.attentionMs).toBe(times.now())
  })

  it('separates current delivery and attention from a previous stream', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    // A report before the first connection remains useful on first attach.
    registry.report(pageA, report(1, { focused: true, visibility: 'visible' }), true)
    registry.attach(pageA, true)
    expect(registry.bestPage()?.pageId).toBe(pageA)
    registry.detach(pageA)
    registry.report(pageA, report(2, { focused: true, visibility: 'visible' }), true)
    registry.attach(pageA, true)
    expect(registry.bestPage()).toBeUndefined()
    expect(registry.get(pageA)).toMatchObject({
      focused: false,
      browserReady: false,
      attentionMs: null,
    })
    expect(registry.report(pageA, report(1), true).accepted).toBe(false)
    expect(registry.bestPage()).toBeUndefined()
    registry.report(pageA, report(3, { focused: true, visibility: 'visible', beat: true }), true)
    expect(registry.bestPage()?.pageId).toBe(pageA)
    expect(registry.get(pageA)?.attentionMs).toBeNull()
  })

  it('does not re-admit in-flight reports from before a replacement stream', () => {
    const registry = new PageRegistry({ now: clock().now })
    registry.attach(pageA, true, 0)
    registry.report(pageA, report(1, { focused: true, visibility: 'visible' }), true)
    expect(registry.bestPage()?.pageId).toBe(pageA)
    registry.attach(pageA, true, 3)
    // The replacement is attached before the old socket closes.
    registry.detach(pageA)
    expect(registry.get(pageA)).toMatchObject({ streams: 1, focused: false, attentionMs: null })
    expect(registry.report(pageA, report(3), true)).toEqual({ accepted: false, reason: 'stale' })
    expect(registry.bestPage()).toBeUndefined()
    expect(registry.report(pageA, report(4, { beat: true }), true).accepted).toBe(true)
    expect(registry.bestPage()?.pageId).toBe(pageA)
  })

  it('never carries earlier attention into a new receiver group', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    const receiver = (byte: string) => `r_${byte.repeat(16)}`
    registry.attach(pageA, true)
    registry.report(pageA, report(1, { receiverId: receiver('11') }), true)
    expect(registry.get(pageA)?.attentionMs).toBe(BASE)
    times.advance(1)
    registry.report(pageA, report(2, { receiverId: receiver('22'), beat: true }), true)
    expect(registry.get(pageA)).toMatchObject({ receiverId: receiver('22'), attentionMs: null })
    registry.report(pageA, report(3, { receiverId: receiver('22') }), true)
    expect(registry.get(pageA)?.attentionMs).toBe(times.now())
    registry.attach(pageA, false)
    expect(registry.get(pageA)).toMatchObject({
      access: 'remote',
      attentionMs: null,
      browserReady: false,
    })
  })

  it('reuses immutable delivery facts but not delivery age or stale defaults', () => {
    const times = clock()
    let enabled = true
    const registry = new PageRegistry({ now: times.now, getDefaultFocusGateEnabled: () => enabled })
    registry.attach(pageA, true)
    registry.report(pageA, report(1), true)
    const first = registry.deliveryPages()
    expect(registry.deliveryPages()).toBe(first)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first[0])).toBe(true)
    times.advance(11 * 60 * 1000)
    expect(registry.deliveryPages()).toBe(first)
    expect(registry.bestPage()).toBeUndefined()
    enabled = false
    const revised = registry.deliveryPages()
    expect(revised).not.toBe(first)
    expect(revised[0]?.focusGateEnabled).toBe(false)
    registry.report(pageA, report(2), true)
    expect(registry.bestPage()?.pageId).toBe(pageA)
    registry.detach(pageA)
    expect(registry.deliveryPages()[0]?.streams).toBe(0)
    times.advance(11 * 60 * 1000)
    expect(registry.prune()).toBe(1)
    expect(registry.deliveryPages()).toEqual([])
  })

  it('remembers whether a page ever held a stream', () => {
    const times = clock()
    const registry = new PageRegistry({ now: times.now })
    registry.report(pageA, report(1))
    expect(registry.get(pageA)?.hasStreamed).toBe(false)
    registry.attach(pageA)
    expect(registry.get(pageA)?.hasStreamed).toBe(true)
    registry.detach(pageA)
    // Losing the stream does not erase the fact that it once existed.
    expect(registry.get(pageA)?.hasStreamed).toBe(true)
    expect(registry.get(pageA)?.streams).toBe(0)
  })

  it('parses only ids in the fixed shape', () => {
    expect(parsePageId(pageA)).toBe(pageA)
    expect(parsePageId('p_short')).toBeNull()
    expect(parsePageId('d_0123456789abcdef')).toBeNull()
  })
})
