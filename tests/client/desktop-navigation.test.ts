// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDesktopNavigation } from '../../src/client/desktop-navigation.ts'
import { parseNavigate } from '../../src/client/event-stream.ts'

const clickId = 'c_0123456789abcdef'
const deliveryId = 'd_0123456789abcdef'
const target = { kind: 'session', sessionId: 'session-a' } as const
const command = {
  clickId,
  deliveryId,
  target,
  atMs: 1,
  deepLink: '#dsh-notify=session%3Asession-a',
}

function fixture() {
  vi.useFakeTimers()
  const listeners = new Set<() => void>()
  const subscribe = (fn: () => void) => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }
  const row = { retainedBy: { mainView: 0 } }
  const sessions = { phase: 'pending', ids: [target.sessionId], byId: { [target.sessionId]: row } }
  const workspaces = { phase: 'pending', archivedSessionIds: [] as string[] }
  const snapshot = { openState: 'loading' }
  const openSession = vi.fn(() => {
    row.retainedBy.mainView = 1
  })
  const services = new Map<string, unknown>([
    [
      'sessions',
      {
        list: { getSnapshot: () => sessions, subscribe },
        binding: () => ({ session: { getSnapshot: () => snapshot, subscribe } }),
      },
    ],
    ['workspaces', { list: { getSnapshot: () => workspaces, subscribe } }],
    ['uiWorkspace', { openSession }],
  ])
  const ack = vi.fn()
  const raise = vi.fn()
  const notice = vi.fn()
  const nav = createDesktopNavigation(
    { get: (name) => services.get(name), on: () => () => undefined, effect: () => () => undefined },
    raise,
    ack,
    notice,
  )
  const emit = async () => {
    for (const fn of [...listeners]) fn()
    await vi.advanceTimersByTimeAsync(0)
  }
  return {
    nav,
    listeners,
    ack,
    raise,
    notice,
    openSession,
    sessions,
    workspaces,
    snapshot,
    emit,
    row,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('desktop notification navigation', () => {
  it('preserves validated delivery ids and still accepts legacy commands', () => {
    expect(parseNavigate(command)).toEqual(command)
    expect(parseNavigate({ ...command, deliveryId: 'bad' })).toBeNull()
    const { deliveryId: _, ...legacy } = command
    expect(parseNavigate(legacy)).toEqual(legacy)
  })

  it('waits for both catalogs, verifies mainView and open state and only replays the ack', async () => {
    const t = fixture()
    t.nav.dispatch(clickId, deliveryId, target.sessionId)
    t.nav.dispatch(clickId, deliveryId, target.sessionId)
    t.sessions.phase = 'ready'
    await t.emit()
    expect(t.openSession).not.toHaveBeenCalled()
    t.workspaces.phase = 'ready'
    await t.emit()
    expect(t.openSession).toHaveBeenCalledWith(target.sessionId)
    expect(t.ack).not.toHaveBeenCalled()
    t.snapshot.openState = 'open'
    await t.emit()
    expect(t.ack).toHaveBeenCalledWith(
      expect.objectContaining({
        clickId,
        deliveryId,
        entry: 'desktop',
        targetKind: 'session',
        result: 'navigated',
      }),
    )
    t.nav.dispatch(clickId, deliveryId, target.sessionId)
    expect(t.ack).toHaveBeenCalledTimes(2)
    expect(t.openSession).toHaveBeenCalledOnce()
    expect(t.raise).toHaveBeenCalledOnce()
    expect(t.notice).not.toHaveBeenCalled()
    expect(t.listeners.size).toBe(0)
  })

  it.each(['archived', 'session-failed'] as const)(
    'explains %s once and only retries the acknowledgement',
    async (reason) => {
      const t = fixture()
      t.sessions.phase = t.workspaces.phase = 'ready'
      if (reason === 'archived') t.workspaces.archivedSessionIds.push(target.sessionId)
      else t.snapshot.openState = 'error'
      t.nav.dispatch(clickId, deliveryId, target.sessionId)
      await t.emit()
      t.nav.dispatch(clickId, deliveryId, target.sessionId)
      expect(t.openSession).toHaveBeenCalledTimes(reason === 'archived' ? 0 : 1)
      expect(t.ack).toHaveBeenCalledTimes(2)
      expect(t.notice).toHaveBeenCalledExactlyOnceWith(reason)
    },
  )

  it('disposes a pending click without a failure notification', async () => {
    const t = fixture()
    t.nav.dispatch(clickId, deliveryId, target.sessionId)
    t.nav.dispose()
    await vi.runAllTimersAsync()
    expect(t.notice).not.toHaveBeenCalled()
    expect(t.ack).not.toHaveBeenCalled()
  })

  it('never reopens a selection the user left while loading', async () => {
    const t = fixture()
    t.sessions.phase = t.workspaces.phase = 'ready'
    t.nav.dispatch(clickId, deliveryId, target.sessionId)
    await t.emit()
    t.row.retainedBy.mainView = 0
    t.snapshot.openState = 'open'
    await t.emit()
    await vi.runAllTimersAsync()
    expect(t.openSession).toHaveBeenCalledOnce()
    expect(t.ack).toHaveBeenCalledWith(expect.objectContaining({ result: 'open-failed' }))
    expect(t.notice).not.toHaveBeenCalled()
  })

  it('ignores a stale command without displacing a newer click and respects the remaining handoff time', async () => {
    const t = fixture()
    const now = Date.now()
    t.nav.dispatch(clickId, deliveryId, target.sessionId, now - 119000)
    t.nav.dispatch('c_0000000000000000', deliveryId, 'other', now - 121000)
    expect(t.raise).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.ack).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ clickId, result: 'not-ready' }),
    )
    expect(t.openSession).not.toHaveBeenCalled()
  })

  it('rejects a catalog update after resume even if the overdue timer has not run', async () => {
    const t = fixture()
    t.nav.dispatch(clickId, deliveryId, target.sessionId)
    await t.emit()
    vi.setSystemTime(Date.now() + 16000)
    t.sessions.phase = 'ready'
    t.workspaces.phase = 'ready'
    t.snapshot.openState = 'open'
    await t.emit()
    expect(t.openSession).not.toHaveBeenCalled()
    expect(t.ack).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ result: 'not-ready' }))
    expect(t.listeners.size).toBe(0)
  })

  it('bounds cold-start waits, cancels superseded requests and releases listeners', async () => {
    const t = fixture()
    t.nav.dispatch(clickId, deliveryId, target.sessionId)
    t.nav.dispatch('c_0000000000000000', deliveryId, target.sessionId)
    await vi.advanceTimersByTimeAsync(15000)
    expect(t.ack).toHaveBeenCalledTimes(2)
    expect(t.ack).toHaveBeenLastCalledWith(expect.objectContaining({ result: 'not-ready' }))
    expect(t.notice).toHaveBeenCalledExactlyOnceWith('not-ready')
    expect(t.listeners.size).toBe(0)
    expect(t.openSession).not.toHaveBeenCalled()
  })
})
