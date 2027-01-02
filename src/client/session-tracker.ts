// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The session currently shown in the main view.
 *
 * DSH has no public "current session" service, but the main view retains its
 * session with the `mainView` source. Newer builds project those counts onto
 * each row of the session list (`byId[id].retainedBy`), so one list
 * subscription answers the question without allocating anything per session.
 *
 * Older builds expose the counts only through `sessions.retainInfo(id)`, whose
 * source lives until the client root is disposed. That path is kept as a
 * bounded fallback: it tracks at most a fixed number of the listed sessions,
 * because a per-session source per session ever listed would accumulate with
 * the catalog. When the service is absent the tracker reports `null`, which
 * only disables session-level silence; tab-level silence and delivery keep
 * working.
 */

import type { SessionsLike, SnapshotStore } from './dsh-ctx.ts'

/** Inputs of the tracker. */
export interface SessionTrackerOptions {
  readonly sessions: SessionsLike | undefined
  readonly onChange: (sessionId: string | null) => void
}

/** The running tracker. */
export interface SessionTracker {
  current(): string | null
  bind(sessions: SessionsLike | undefined): void
  dispose(): void
}

interface Entry {
  readonly store: SnapshotStore<{ readonly retainedBy?: Readonly<Record<string, number>> }>
  readonly unsubscribe: () => void
}

/** Upper bound for the per-id fallback, when the list has no `byId` rows. */
const MAX_FALLBACK_TRACKED = 256

/** Create the tracker; disposal removes every subscription it added. */
export function createSessionTracker(options: SessionTrackerOptions): SessionTracker {
  let sessions: SessionsLike | undefined
  let currentId: string | null = null
  const entries = new Map<string, Entry>()
  let listUnsubscribe: (() => void) | undefined
  let disposed = false

  const publish = (next: string | null): void => {
    if (next === currentId) return
    currentId = next
    options.onChange(next)
  }

  const recomputeLegacy = (): void => {
    if (disposed || sessions === undefined) return
    for (const [id, entry] of entries) {
      if ((entry.store.getSnapshot().retainedBy?.mainView ?? 0) > 0) {
        publish(id)
        return
      }
    }
    publish(null)
  }

  const releaseEntries = (): void => {
    for (const entry of entries.values()) entry.unsubscribe()
    entries.clear()
  }

  const sync = (): void => {
    if (disposed || sessions === undefined) return
    const state = sessions.list.getSnapshot()
    if (state.phase === 'pending') {
      releaseEntries()
      publish(null)
      return
    }
    if (state.byId !== undefined) {
      if (entries.size) releaseEntries()
      // The workspace retains the new row before releasing the previous one.
      // Keep the current row through that overlap and skip a full catalog scan
      // on every unrelated row update.
      const rows = state.byId
      if (currentId !== null && (rows[currentId]?.retainedBy?.mainView ?? 0) > 0) return
      publish(state.ids.find((id) => (rows[id]?.retainedBy?.mainView ?? 0) > 0) ?? null)
      return
    }
    const ids = new Set(state.ids)
    for (const [id, entry] of entries) {
      if (ids.has(id)) continue
      entry.unsubscribe()
      entries.delete(id)
    }
    for (const id of ids) {
      if (entries.size >= MAX_FALLBACK_TRACKED) break
      if (entries.has(id)) continue
      try {
        const store = sessions.retainInfo(id)
        entries.set(id, { store, unsubscribe: store.subscribe(recomputeLegacy) })
      } catch {
        // A session that disappeared between snapshot and subscription is not
        // an error; the next list snapshot will add it if it comes back.
      }
    }
    recomputeLegacy()
  }

  const unbind = (): void => {
    sessions = undefined
    listUnsubscribe?.()
    listUnsubscribe = undefined
    releaseEntries()
  }
  const bind = (next: SessionsLike | undefined): void => {
    if (disposed || sessions === next) return
    unbind()
    if (!next) {
      publish(null)
      return
    }
    sessions = next
    listUnsubscribe = next.list.subscribe(sync)
    sync()
  }
  bind(options.sessions)

  return {
    bind,
    current: () => currentId,
    dispose() {
      if (disposed) return
      disposed = true
      unbind()
    },
  }
}
