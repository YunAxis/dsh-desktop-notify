// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Deep-link navigation with at most one parked waiter.
 *
 * On a fresh tab uiWorkspace can be mounted before sessions has received
 * its first catalog. DSH rejects a valid id as unknown during that gap.
 * Observe both readiness events before attempting to open the target once.
 *
 * A listener per click would accumulate for the whole page lifetime if the
 * service never appeared. Instead the newest target replaces the parked one,
 * the wait expires, and disposal removes both listener and timer.
 */

import type { ClickTarget } from '../shared/target.ts'
import { type ClientContext, type SessionsLike, serviceOf } from './dsh-ctx.ts'
import { type NavigateOutcome, navigationServiceFor, openTarget } from './navigate.ts'

/** Shared deadline for service registration and the first session list. */
export const NAVIGATE_WAIT_MS = 15_000
const NOT_READY = { ok: false, reason: 'not-ready' } as const

function sessionCatalog(ctx: ClientContext, target: ClickTarget) {
  return target.kind === 'session' ? serviceOf<SessionsLike>(ctx, 'sessions')?.list : undefined
}

/** One navigation executor bound to a page's client context. */
export interface NavigationQueue {
  /** Execute now, or park this target until the workspace service appears. */
  dispatch(
    target: ClickTarget,
    onOutcome?: (outcome: NavigateOutcome) => void,
    allowed?: () => boolean,
  ): void
  /** Drop a parked target if its original authority has been withdrawn. */
  recheck(): void
  cancelPending(): void
  /** Settle a parked target as `not-ready` and remove its listener. */
  dispose(): void
}

interface Waiter {
  settle(outcome: NavigateOutcome): void
  allowed(): boolean
}

/** Build the queue for one page. */
export function createNavigationQueue(
  ctx: ClientContext,
  waitMs: number = NAVIGATE_WAIT_MS,
): NavigationQueue {
  let parked: Waiter | undefined
  let closed = false
  let latest = 0

  const dispatch: NavigationQueue['dispatch'] = (target, onOutcome, allowed = () => true) => {
    if (closed || !allowed()) {
      onOutcome?.(NOT_READY)
      return
    }
    // A new click supersedes anything parked, whether or not it runs now: an
    // immediate success must not leave an older target to fire later.
    const generation = ++latest
    parked?.settle(NOT_READY)
    // Settling invokes user code synchronously. It can itself dispatch or dispose.
    const current = () => !closed && generation === latest
    if (!current()) {
      onOutcome?.(NOT_READY)
      return
    }
    let hadCatalog = false
    let pending = false
    try {
      const list = sessionCatalog(ctx, target)
      hadCatalog = list !== undefined
      pending = list?.getSnapshot().phase === 'pending'
    } catch {
      onOutcome?.(NOT_READY)
      return
    }
    if (!current() || !allowed()) {
      onOutcome?.(NOT_READY)
      return
    }
    const immediate = pending ? NOT_READY : openTarget(ctx, target)
    if (immediate.ok || immediate.reason !== 'not-ready') {
      onOutcome?.(immediate)
      return
    }
    const service = navigationServiceFor(target)
    if (service === null || !current()) {
      onOutcome?.(immediate)
      return
    }
    let done = false
    let off: (() => void) | undefined
    let watched: SessionsLike['list'] | undefined
    let offList: (() => void) | undefined
    const unwatch = (): void => {
      watched = undefined
      offList?.()
      offList = undefined
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = Date.now() + waitMs
    const settle = (outcome: NavigateOutcome): void => {
      if (done) return
      done = true
      unwatch()
      off?.()
      off = undefined
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      if (parked?.settle === settle) parked = undefined
      onOutcome?.(outcome)
    }
    parked = { settle, allowed }
    let running = false
    let queued = false
    // DSH's startup selection can publish nested list updates inside retain().
    // Finish that stack before selecting the notification's session.
    const afterCatalogUpdate = (): void => {
      if (done || queued) return
      queued = true
      queueMicrotask(() => {
        queued = false
        resume()
      })
    }
    const resume = (): void => {
      if (done || running || queued) return
      // A restored tab can process a catalog update before its overdue timer.
      if (!current() || Date.now() >= deadline || !allowed()) {
        settle(NOT_READY)
        return
      }
      running = true
      try {
        const list = sessionCatalog(ctx, target)
        // Older hosts may have no list. Once a list has been observed, its
        // removal is a service transition, not evidence the catalog is ready.
        if (hadCatalog && !list) {
          unwatch()
          return
        }
        if (list) hadCatalog = true
        if (list?.getSnapshot().phase === 'pending') {
          if (list === watched) return
          unwatch()
          watched = list
          offList = list.subscribe(afterCatalogUpdate)
          // A store may publish synchronously while subscribing.
          if (done) {
            unwatch()
            return
          }
          if (list.getSnapshot().phase !== 'pending') afterCatalogUpdate()
          return
        }
        // openSession retains the session, which can update this same list.
        unwatch()
        if (!current() || Date.now() >= deadline || !allowed()) {
          settle(NOT_READY)
          return
        }
        const result = openTarget(ctx, target)
        if (result.ok || result.reason !== 'not-ready') settle(result)
      } catch {
        settle(NOT_READY)
      } finally {
        running = false
      }
    }
    try {
      off = ctx.on('internal/service', (name) => {
        if (name === service || (target.kind === 'session' && name === 'sessions')) resume()
      })
      if (pending) resume()
    } catch {
      settle(immediate)
      return
    }
    if (done) {
      off?.()
      return
    }
    timer = setTimeout(() => {
      settle(NOT_READY)
    }, waitMs)
  }

  const cancelPending = () => parked?.settle(NOT_READY)
  return {
    dispatch,
    cancelPending,
    recheck() {
      if (parked && !parked.allowed()) cancelPending()
    },
    dispose: () => {
      closed = true
      cancelPending()
    },
  }
}
