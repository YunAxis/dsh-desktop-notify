// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import type { ClientContext } from '../../src/client/dsh-ctx.ts'
import type { NavigateOutcome } from '../../src/client/navigate.ts'
import { createNavigationQueue } from '../../src/client/navigation-queue.ts'

interface Harness {
  readonly ctx: ClientContext
  readonly services: Map<string, unknown>
  readonly workspace: { openSession: ReturnType<typeof vi.fn> }
  emit(name: string): void
  listeners(): number
}

function harness(withWorkspace = false): Harness {
  const services = new Map<string, unknown>()
  const listeners = new Set<(name: string) => void>()
  const workspace = { openSession: vi.fn() }
  if (withWorkspace) services.set('uiWorkspace', workspace)
  const ctx: ClientContext = {
    effect: () => () => undefined,
    get: (name) => services.get(name),
    on: (_event, listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  return {
    ctx,
    services,
    workspace,
    emit: (name) => {
      for (const listener of [...listeners]) listener(name)
    },
    listeners: () => listeners.size,
  }
}

const target = { kind: 'session', sessionId: 'session-a' } as const

function catalog() {
  const listeners = new Set<() => void>()
  let phase = 'pending'
  const emit = () => {
    for (const listener of [...listeners]) listener()
  }
  return {
    list: {
      getSnapshot: () => ({ ids: phase === 'ready' ? [target.sessionId] : [], phase }),
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    emit,
    ready() {
      phase = 'ready'
      emit()
    },
    listeners: () => listeners.size,
  }
}

describe('createNavigationQueue', () => {
  it.each([true, false])(
    'waits for both the workspace and the first session list (workspace first: %s)',
    async (first) => {
      const t = harness(first)
      const sessions = catalog()
      t.services.set('sessions', sessions)
      const result = vi.fn()
      const queue = createNavigationQueue(t.ctx)
      // Retaining the session updates the same list synchronously.
      t.workspace.openSession.mockImplementation(sessions.emit)
      queue.dispatch(target, result)
      sessions.emit()
      expect(t.workspace.openSession).not.toHaveBeenCalled()
      expect(result).not.toHaveBeenCalled()
      sessions.ready()
      await Promise.resolve()
      if (!first) {
        expect(result).not.toHaveBeenCalled()
        t.services.set('uiWorkspace', t.workspace)
        t.emit('uiWorkspace')
      }
      expect(t.workspace.openSession).toHaveBeenCalledExactlyOnceWith('session-a')
      expect(result).toHaveBeenCalledExactlyOnceWith({ ok: true })
      expect(sessions.listeners()).toBe(0)
      expect(t.listeners()).toBe(0)
    },
  )

  it('lets the host finish restoring its prior selection before revealing a deep link', async () => {
    const t = harness(true)
    const sessions = catalog()
    t.services.set('sessions', sessions)
    let selected = ''
    t.workspace.openSession.mockImplementation((id: string) => {
      selected = id
    })
    createNavigationQueue(t.ctx).dispatch(target)
    sessions.ready()
    sessions.emit()
    // The initial retain publishes a nested list change before replaceMain returns.
    selected = 'restored'
    await Promise.resolve()
    expect(selected).toBe('session-a')
    expect(t.workspace.openSession).toHaveBeenCalledOnce()
  })

  it('holds a click through the gap between service withdrawal and replacement', async () => {
    const t = harness(true)
    const old = catalog()
    const next = catalog()
    t.services.set('sessions', old)
    const queue = createNavigationQueue(t.ctx)
    queue.dispatch(target)
    t.services.delete('sessions')
    t.emit('sessions')
    expect(old.listeners()).toBe(0)
    old.ready()
    await Promise.resolve()
    expect(t.workspace.openSession).not.toHaveBeenCalled()
    t.services.set('sessions', next)
    t.emit('sessions')
    next.ready()
    await Promise.resolve()
    expect(t.workspace.openSession).toHaveBeenCalledExactlyOnceWith(target.sessionId)
    expect(next.listeners()).toBe(0)
    expect(t.listeners()).toBe(0)
  })

  it('rejects a catalog callback before the suspended tab can run its expired timer', async () => {
    vi.useFakeTimers()
    try {
      const t = harness(true)
      const sessions = catalog()
      t.services.set('sessions', sessions)
      const outcome = vi.fn()
      createNavigationQueue(t.ctx, 100).dispatch(target, outcome)
      vi.setSystemTime(Date.now() + 500)
      sessions.ready()
      await Promise.resolve()
      expect(t.workspace.openSession).not.toHaveBeenCalled()
      expect(outcome).toHaveBeenCalledExactlyOnceWith({ ok: false, reason: 'not-ready' })
      expect(t.listeners()).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a newer reentrant click when settling a superseded waiter', () => {
    const t = harness()
    const queue = createNavigationQueue(t.ctx)
    const newest = { ...target, sessionId: 'newest' }
    queue.dispatch(target, () => queue.dispatch(newest))
    queue.dispatch({ ...target, sessionId: 'middle' })
    expect(t.listeners()).toBe(1)
    t.services.set('uiWorkspace', t.workspace)
    t.emit('uiWorkspace')
    expect(t.workspace.openSession).toHaveBeenCalledExactlyOnceWith('newest')
    expect(t.listeners()).toBe(0)
  })

  it('observes a replacement catalog while the workspace mounts', async () => {
    const t = harness()
    const old = catalog()
    const current = catalog()
    const queue = createNavigationQueue(t.ctx)
    queue.dispatch(target)
    t.services.set('sessions', old)
    t.emit('sessions')
    t.services.set('uiWorkspace', t.workspace)
    t.emit('uiWorkspace')
    t.services.set('sessions', current)
    t.emit('sessions')
    expect(old.listeners()).toBe(0)
    old.ready()
    expect(t.workspace.openSession).not.toHaveBeenCalled()
    current.ready()
    await Promise.resolve()
    expect(t.workspace.openSession).toHaveBeenCalledOnce()
    expect(current.listeners()).toBe(0)
  })

  it.each(['revoked', 'replaced', 'disposed', 'timeout'])(
    'drops a pending catalog subscription when %s',
    async (why) => {
      vi.useFakeTimers()
      try {
        const t = harness(true)
        const sessions = catalog()
        t.services.set('sessions', sessions)
        const queue = createNavigationQueue(t.ctx, 100)
        const result = vi.fn()
        let allowed = true
        queue.dispatch(target, result, () => allowed)
        expect(sessions.listeners()).toBe(1)
        sessions.ready()
        if (why === 'revoked') allowed = false
        if (why === 'replaced') queue.dispatch({ kind: 'none' })
        if (why === 'disposed') queue.dispose()
        if (why === 'timeout') vi.advanceTimersByTime(100)
        await Promise.resolve()
        expect(t.workspace.openSession).not.toHaveBeenCalled()
        expect(result).toHaveBeenCalledExactlyOnceWith({ ok: false, reason: 'not-ready' })
        expect(sessions.listeners()).toBe(0)
        expect(t.listeners()).toBe(0)
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('does not retry a missing session reported by a ready catalog', () => {
    const t = harness(true)
    const sessions = catalog()
    sessions.ready()
    t.services.set('sessions', sessions)
    t.workspace.openSession.mockImplementation(() => {
      throw new Error('sessions.retain: unknown session')
    })
    const result = vi.fn()
    createNavigationQueue(t.ctx).dispatch({ kind: 'session', sessionId: 'missing' }, result)
    sessions.emit()
    expect(t.workspace.openSession).toHaveBeenCalledOnce()
    expect(result).toHaveBeenCalledExactlyOnceWith({ ok: false, reason: 'session-failed' })
    expect(sessions.listeners()).toBe(0)
  })

  it('handles a snapshot that becomes ready inside subscribe without another event', async () => {
    const t = harness(true)
    const sessions = catalog()
    const stop = vi.fn()
    t.services.set('sessions', {
      list: {
        getSnapshot: sessions.list.getSnapshot,
        subscribe() {
          sessions.ready()
          return stop
        },
      },
    })
    createNavigationQueue(t.ctx).dispatch(target)
    await Promise.resolve()
    expect(t.workspace.openSession).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalledOnce()
    expect(t.listeners()).toBe(0)
  })

  it('continues to use older session services without a phase', () => {
    const t = harness(true)
    const subscribe = vi.fn()
    t.services.set('sessions', { list: { getSnapshot: () => ({ ids: [] }), subscribe } })
    createNavigationQueue(t.ctx).dispatch(target)
    expect(t.workspace.openSession).toHaveBeenCalledOnce()
    expect(subscribe).not.toHaveBeenCalled()
  })

  it('waits through an unavailable service and an unmount before the workspace arrives', () => {
    const test = harness()
    const get = vi.fn(test.ctx.get).mockImplementationOnce(() => {
      throw new Error('not available')
    })
    const outcome = vi.fn()
    const queue = createNavigationQueue({ ...test.ctx, get })
    queue.dispatch(target, outcome)
    test.emit('uiWorkspace')
    expect(outcome).not.toHaveBeenCalled()
    test.services.set('uiWorkspace', test.workspace)
    test.emit('uiWorkspace')
    expect(outcome).toHaveBeenCalledExactlyOnceWith({ ok: true })
    expect(test.listeners()).toBe(0)
    queue.dispose()
  })

  it('ignores a queued service callback after disposal', () => {
    const test = harness()
    let fire: (() => void) | undefined
    const queue = createNavigationQueue({
      ...test.ctx,
      on: (_name, listener) => {
        fire = () => listener('uiWorkspace')
        return vi.fn()
      },
    })
    queue.dispatch(target)
    queue.dispose()
    test.services.set('uiWorkspace', test.workspace)
    fire?.()
    expect(test.workspace.openSession).not.toHaveBeenCalled()
  })

  it('cleans up even when the workspace arrives synchronously during subscription', () => {
    vi.useFakeTimers()
    try {
      const test = harness()
      const off = vi.fn()
      const queue = createNavigationQueue({
        ...test.ctx,
        on: (_name, listener) => {
          test.services.set('uiWorkspace', test.workspace)
          listener('uiWorkspace')
          return off
        },
      })
      queue.dispatch(target)
      expect(test.workspace.openSession).toHaveBeenCalledOnce()
      expect(off).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
      queue.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('executes immediately when the workspace service is available', () => {
    const test = harness(true)
    const outcomes: NavigateOutcome[] = []
    createNavigationQueue(test.ctx).dispatch(target, (outcome) => outcomes.push(outcome))
    expect(outcomes).toEqual([{ ok: true }])
    expect(test.workspace.openSession).toHaveBeenCalledWith('session-a')
    expect(test.listeners()).toBe(0)
  })

  it('parks the target until the service registers, then removes the listener', () => {
    const test = harness(false)
    const outcomes: NavigateOutcome[] = []
    createNavigationQueue(test.ctx).dispatch(target, (outcome) => outcomes.push(outcome))
    expect(outcomes).toEqual([])
    expect(test.listeners()).toBe(1)
    test.emit('someOtherService')
    expect(outcomes).toEqual([])
    test.services.set('uiWorkspace', test.workspace)
    test.emit('uiWorkspace')
    expect(outcomes).toEqual([{ ok: true }])
    expect(test.workspace.openSession).toHaveBeenCalledWith('session-a')
    expect(test.listeners()).toBe(0)
  })

  it('parks the plugins page until pluginNavigation registers', () => {
    const test = harness(false)
    const outcomes: NavigateOutcome[] = []
    let opened = 0
    const pluginNavigation = {
      openList: () => {
        opened += 1
      },
    }
    createNavigationQueue(test.ctx).dispatch({ kind: 'page', page: 'plugins' }, (outcome) =>
      outcomes.push(outcome),
    )
    expect(outcomes).toEqual([])
    expect(test.listeners()).toBe(1)

    test.emit('uiWorkspace')
    expect(outcomes).toEqual([])

    test.services.set('pluginNavigation', pluginNavigation)
    test.emit('pluginNavigation')
    expect(outcomes).toEqual([{ ok: true }])
    expect(opened).toBe(1)
    expect(test.listeners()).toBe(0)
  })

  it('retains the ChatGPT detail target while plugin navigation boots', () => {
    const test = harness(false)
    const outcome = vi.fn()
    const openBundle = vi.fn()
    const openList = vi.fn()
    const queue = createNavigationQueue(test.ctx)
    queue.dispatch({ kind: 'page', page: 'dsh-chatgpt-sub' }, outcome)
    expect(outcome).not.toHaveBeenCalled()
    test.services.set('pluginNavigation', { openList, openBundle })
    test.emit('pluginNavigation')
    expect(outcome).toHaveBeenCalledExactlyOnceWith({ ok: true })
    expect(openBundle).toHaveBeenCalledExactlyOnceWith('dsh-chatgpt-sub')
    expect(openList).not.toHaveBeenCalled()
    expect(test.listeners()).toBe(0)
  })

  it('keeps at most one parked target: the newest replaces the older', () => {
    const test = harness(false)
    const outcomes: NavigateOutcome[] = []
    const queue = createNavigationQueue(test.ctx)
    queue.dispatch({ kind: 'session', sessionId: 'old' }, (outcome) => outcomes.push(outcome))
    queue.dispatch({ kind: 'session', sessionId: 'new' }, (outcome) => outcomes.push(outcome))
    expect(outcomes).toEqual([{ ok: false, reason: 'not-ready' }])
    expect(test.listeners()).toBe(1)
    queue.dispose()
    expect(test.listeners()).toBe(0)
  })

  it('settles the parked target when a later click resolves immediately', () => {
    const test = harness(false)
    const outcomes: NavigateOutcome[] = []
    const queue = createNavigationQueue(test.ctx)
    queue.dispatch({ kind: 'session', sessionId: 'old' }, (outcome) => outcomes.push(outcome))
    queue.dispatch({ kind: 'none' }, (outcome) => outcomes.push(outcome))
    expect(outcomes).toEqual([{ ok: false, reason: 'not-ready' }, { ok: true }])
    expect(test.listeners()).toBe(0)
    // The superseded target must not run when the service event arrives.
    test.emit('uiWorkspace')
    expect(test.workspace.openSession).not.toHaveBeenCalled()
  })

  it('refuses to park anything after dispose', () => {
    const test = harness(false)
    const outcomes: NavigateOutcome[] = []
    const queue = createNavigationQueue(test.ctx)
    queue.dispose()
    queue.dispatch(target, (outcome) => outcomes.push(outcome))
    expect(outcomes).toEqual([{ ok: false, reason: 'not-ready' }])
    expect(test.listeners()).toBe(0)
  })

  it('expires a wait that never sees the service', async () => {
    const test = harness(false)
    const outcomes: NavigateOutcome[] = []
    const queue = createNavigationQueue(test.ctx, 10)
    queue.dispatch(target, (outcome) => outcomes.push(outcome))
    await new Promise((resolve) => {
      setTimeout(resolve, 30)
    })
    expect(outcomes).toEqual([{ ok: false, reason: 'not-ready' }])
    expect(test.listeners()).toBe(0)
  })

  it('settles a parked target and detaches on dispose', () => {
    const test = harness(false)
    const outcomes: NavigateOutcome[] = []
    const queue = createNavigationQueue(test.ctx)
    queue.dispatch(target, (outcome) => outcomes.push(outcome))
    queue.dispose()
    expect(outcomes).toEqual([{ ok: false, reason: 'not-ready' }])
    expect(test.listeners()).toBe(0)
    // A second dispose is a no-op.
    queue.dispose()
    expect(outcomes).toHaveLength(1)
  })
})
