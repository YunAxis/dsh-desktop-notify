// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Page snapshot facts and the one rule for choosing a delivery page.
 *
 * Deliveries need a live SSE stream and usable page permissions. Click
 * confidence and fresh attention determine preference, not the latest beat.
 *
 * Two clocks are kept apart: `lastSeenMs` is liveness and decides delivery,
 * `attentionMs` is the last user-driven report and decides silence.
 */

import { LIMITS, type PagePermission } from '../shared/contract.ts'

/** Transport locality observed by the host, not a user identity. */
export type PageAccess = 'local' | 'remote'

/** The page facts delivery and silence decisions need. */
export interface DeliveryPage {
  readonly pageId: string
  readonly receiverId?: string | undefined
  /** Missing locality is not proof of a local receiver. */
  readonly access?: PageAccess
  /** Only the local Desktop renderer can share the host's native surface. */
  readonly hostDesktop?: boolean
  readonly focused: boolean
  readonly sessionId: string | null
  readonly lastSeenMs: number
  /**
   * Last user-driven report. `undefined` is an older page snapshot and falls
   * back to `lastSeenMs`; `null` means no attention report has arrived yet.
   */
  readonly attentionMs?: number | null
  readonly streams: number
  /** Missing means an older page report; treat it as browser-capable. */
  readonly permission?: PagePermission
  /** False when the page's browser setup cannot deliver. */
  readonly browserReady?: boolean
  /** Independent site/profile opt-out and focus gate. Older pages default to on. */
  readonly browserEnabled?: boolean
  readonly focusGateEnabled?: boolean
  /** Unconfirmed click compatibility should not take a delivery from a known-good lane. */
  readonly clickReady?: boolean
}

/** Unknown receivers stay page-local, rather than being merged by network address. */
export function receiverKey(page: DeliveryPage): string {
  return `${page.access === 'local' ? 'local' : 'remote'}:${page.receiverId ?? page.pageId}`
}

/** Elapsed time clamped at zero, so a clock jump cannot look like the future. */
export function ageMs(lastSeenMs: number, now: number): number {
  return Math.max(0, now - lastSeenMs)
}

/** Whether the page reported inside the presence window (transport liveness). */
export function isLive(page: DeliveryPage, now: number): boolean {
  return ageMs(page.lastSeenMs, now) <= LIMITS.pageIdleMs
}

function isPermitted(page: DeliveryPage): boolean {
  return page.permission === undefined || page.permission === 'granted'
}

/** Whether a page is attached, allowed to notify, and fresh enough. */
export function isDeliverable(page: DeliveryPage, now: number): boolean {
  return (
    page.browserEnabled !== false &&
    isPermitted(page) &&
    page.browserReady !== false &&
    page.streams > 0 &&
    isLive(page, now)
  )
}

function attentionOf(page: DeliveryPage): number | null {
  return page.attentionMs === undefined ? page.lastSeenMs : page.attentionMs
}

/** Whether a page is fresh enough to make a silence decision. */
export function isFresh(page: DeliveryPage, now: number): boolean {
  if (page.streams <= 0) return false
  // Missing attention is an older snapshot; it never means "the user just
  // looked". A null attention is a page known not to have reported one yet.
  const attention = attentionOf(page)
  return attention !== null && ageMs(attention, now) <= LIMITS.pageFreshMs
}

function isBetter(candidate: DeliveryPage, current: DeliveryPage, now: number): boolean {
  const candidateFocus = candidate.focused && isFresh(candidate, now)
  const currentFocus = current.focused && isFresh(current, now)
  if (candidateFocus !== currentFocus) return candidateFocus
  const candidateAttention = attentionOf(candidate) ?? Number.NEGATIVE_INFINITY
  const currentAttention = attentionOf(current) ?? Number.NEGATIVE_INFINITY
  if (candidateAttention !== currentAttention) return candidateAttention > currentAttention
  if (candidate.lastSeenMs !== current.lastSeenMs) return candidate.lastSeenMs > current.lastSeenMs
  return candidate.pageId < current.pageId
}

/**
 * Why no page can take a delivery, for diagnostics.
 *
 * Only pages holding a stream are considered: a page that is closed is
 * `no-page`, not a broken one.
 */
export type PageRefusal =
  | 'no-page'
  | 'insecure-context'
  | 'permission'
  | 'browser-opted-out'
  | 'browser-ready'
  | 'page-idle'

/** The first unsatisfied delivery condition, ignoring pages filtered by an earlier condition. */
export function deliveryRefusal(pages: readonly DeliveryPage[]): PageRefusal {
  const attached = pages.filter((page) => page.streams > 0)
  if (attached.length === 0) return 'no-page'
  const enabled = attached.filter((page) => page.browserEnabled !== false)
  if (enabled.length === 0) return 'browser-opted-out'
  const permitted = enabled.filter(isPermitted)
  if (permitted.length === 0) {
    return enabled.every((page) => page.permission === 'insecure')
      ? 'insecure-context'
      : 'permission'
  }
  if (permitted.every((page) => page.browserReady === false)) return 'browser-ready'
  return 'page-idle'
}

/**
 * The page a click command goes to, or `undefined` when none is attached.
 *
 * A click only needs a live SSE stream: permission and freshness describe
 * whether a page can *display a browser notification*, not whether it can
 * receive a navigate command. Keeping the two decisions apart is what lets a
 * denied-permission or long-idle page still switch to the clicked session.
 */
export function pickAttachedPage(
  pages: readonly DeliveryPage[],
  now: number,
): DeliveryPage | undefined {
  let best: DeliveryPage | undefined
  for (const page of pages) {
    if (page.streams <= 0) continue
    if (best === undefined || isBetter(page, best, now)) best = page
  }
  return best
}

/**
 * The page a delivery goes to, or `undefined` when none is attached.
 *
 * Prefer a reliable click path, then fresh focus and recent human attention.
 * A transport heartbeat does not make a browser the primary receiver.
 */
export function pickDeliveryPage(
  pages: readonly DeliveryPage[],
  now: number,
): DeliveryPage | undefined {
  let best: DeliveryPage | undefined
  for (const page of pages) {
    if (!isDeliverable(page, now)) continue
    const known = page.clickReady !== false
    if (
      best === undefined ||
      (known === (best.clickReady !== false) ? isBetter(page, best, now) : known)
    ) {
      best = page
    }
  }
  return best
}
