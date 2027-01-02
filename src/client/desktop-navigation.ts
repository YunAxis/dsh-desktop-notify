// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { type AckResult, DESKTOP_HANDOFF_MS, type DesktopAckReport } from '../shared/contract.ts'
import {
  type ClientContext,
  type SessionsLike,
  type SnapshotStore,
  serviceOf,
  type UiWorkspaceLike,
} from './dsh-ctx.ts'
import { NAVIGATE_WAIT_MS } from './navigation-queue.ts'

interface DesktopSessions extends SessionsLike {
  binding?(
    id: string,
  ): { session: SnapshotStore<{ openState: string; removed?: boolean }> } | undefined
}

interface Workspaces {
  list: SnapshotStore<{ phase?: string; archivedSessionIds?: readonly string[] }>
}

export type DesktopFailure = 'archived' | 'session-failed' | 'not-ready'

/** Only native desktop commands carry a delivery id and need verified acknowledgements. */
export function createDesktopNavigation(
  ctx: ClientContext,
  raise: (id: string) => void,
  ack: (report: DesktopAckReport) => void,
  notice?: (reason: DesktopFailure) => void,
) {
  const completed = new Map<string, DesktopAckReport>()
  let pending: { clickId: string; stop: (report: boolean) => void } | undefined
  let disposed = false

  const cancel = () => pending?.stop(true)
  function dispatch(clickId: string, deliveryId: string, id: string, clickedAt = Date.now()): void {
    if (disposed || pending?.clickId === clickId) return
    const now = Date.now()
    const deadline = Math.min(now + NAVIGATE_WAIT_MS, clickedAt + DESKTOP_HANDOFF_MS)
    if (deadline <= now) return
    const prior = completed.get(clickId)
    if (prior) {
      ack(prior)
      return
    }
    cancel()
    raise(id)

    let opened = false
    let queued = false
    let selected = false
    const listeners = new Map<SnapshotStore<unknown>, () => void>()
    const finish = (result: AckResult, detail: string, report = true) => {
      if (pending?.clickId !== clickId) return
      pending = undefined
      clearTimeout(timeout)
      off()
      for (const unsubscribe of listeners.values()) unsubscribe()
      if (!report) return
      const value: DesktopAckReport = {
        clickId,
        deliveryId,
        entry: 'desktop',
        targetKind: 'session',
        result,
        detail,
      }
      completed.set(clickId, value)
      if (completed.size > 256) completed.delete(completed.keys().next().value as string)
      ack(value)
      if (detail === 'archived' || detail === 'session-failed' || detail === 'not-ready') {
        notice?.(detail)
      }
    }
    // Never open inside a list update: DSH may still hold both main references.
    function schedule(): void {
      if (queued) return
      queued = true
      queueMicrotask(() => {
        queued = false
        if (pending?.clickId !== clickId) return
        try {
          check()
        } catch {
          finish('open-failed', 'session-failed')
        }
      })
    }
    function watch<T>(store: SnapshotStore<T>): T {
      if (!listeners.has(store)) listeners.set(store, store.subscribe(schedule))
      return store.getSnapshot()
    }
    function check(): void {
      // After resume a catalog microtask may precede an already expired timer.
      if (Date.now() >= deadline) {
        finish('not-ready', 'not-ready')
        return
      }
      const ui = serviceOf<UiWorkspaceLike>(ctx, 'uiWorkspace')
      const sessions = serviceOf<DesktopSessions>(ctx, 'sessions')
      const workspaces = serviceOf<Workspaces>(ctx, 'workspaces')
      if (!ui || !sessions || !workspaces) return
      const catalog = watch(sessions.list)
      const projects = watch(workspaces.list)
      if (catalog.phase === 'pending' || projects.phase === 'pending') return
      if (projects.archivedSessionIds?.includes(id)) {
        finish('open-failed', 'archived')
        return
      }
      if (!opened) {
        if (!catalog.ids.includes(id)) return
        opened = true
        // selectPanel(null) in openSession cancels an unfinished startup restore.
        ui.openSession(id)
        schedule()
        return
      }
      const row = catalog.byId?.[id] ?? watch(sessions.retainInfo(id))
      if (!row.retainedBy?.mainView) {
        if (selected) finish('open-failed', 'superseded')
        return
      }
      selected = true
      if (sessions.binding) {
        const binding = sessions.binding(id)
        if (!binding) return
        const state = watch(binding.session)
        if (state.removed || state.openState === 'error') {
          finish('open-failed', 'session-failed')
          return
        }
        if (state.openState !== 'open') return
      }
      finish('navigated', 'session')
    }
    pending = { clickId, stop: (report) => finish('not-ready', 'superseded', report) }
    const timeout = setTimeout(
      () => finish('not-ready', 'not-ready'),
      Math.max(0, deadline - Date.now()),
    )
    const off = ctx.on('internal/service', (name) => {
      if (name === 'uiWorkspace' || name === 'sessions' || name === 'workspaces') schedule()
    })
    schedule()
  }

  return {
    dispatch,
    cancel,
    dispose() {
      disposed = true
      pending?.stop(false)
      completed.clear()
    },
  }
}
