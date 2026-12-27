// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The click orchestration behind `notificationclick`.
 *
 * The service worker itself is a thin binding: this module owns the decision
 * order (focus an existing window, otherwise open the deep link), the ack
 * report, and the duplicate-dispatch guard, with every browser capability
 * injected so the order can be tested without a worker.
 */

import type { AckReport, AckResult, ClickEntry } from '../shared/contract.ts'
import type { ClickTarget } from '../shared/target.ts'
import { notificationLink } from './deeplink.ts'
import { closeNotification } from './notify.ts'
import { parseClickData } from './sw-message.ts'
import type { NavigateMessage, SwNotificationClickEvent, SwWindowClient } from './sw-types.ts'

/** Browser surface the worker binds; `service-worker.ts` is the only consumer. */
export interface NotificationClickPort {
  readonly origin: string
  matchAllWindows(): Promise<readonly SwWindowClient[]>
  focusWindow(window: SwWindowClient): Promise<boolean>
  postMessage(window: SwWindowClient, message: NavigateMessage): void
  openWindow(url: string): Promise<SwWindowClient | null>
  postAck(report: AckReport): Promise<void>
  now(): number
}

/** Entrance recorded for every ack this module sends. */
const ENTRY: ClickEntry = 'browser-sw'

/**
 * How long a click id stays remembered. A notification can only be clicked
 * once, so this only absorbs a replayed dispatch while the worker is alive;
 * the host dedupes `click.completed` by click id independently.
 */
const CLICK_DEDUPE_MS = 60_000

/** Bound for the remembered click ids; evicts the oldest first. */
const TRACKED_CLICKS_MAX = 32

const handledClicks = new Map<string, number>()

/**
 * Claim one click id for this worker lifetime.
 *
 * Returns false when the same id was handled less than {@link CLICK_DEDUPE_MS}
 * ago, so a replayed event cannot open a second window or navigate twice.
 */
function claimClick(clickId: string, nowMs: number): boolean {
  const handledAt = handledClicks.get(clickId)
  if (handledAt !== undefined) {
    if (nowMs - handledAt < CLICK_DEDUPE_MS) return false
    handledClicks.delete(clickId)
  }
  if (handledClicks.size >= TRACKED_CLICKS_MAX) {
    const oldest = handledClicks.keys().next().value
    if (oldest !== undefined) handledClicks.delete(oldest)
  }
  handledClicks.set(clickId, nowMs)
  return true
}

function isDshWindow(window: SwWindowClient, origin: string): boolean {
  try {
    const url = new URL(window.url)
    return url.origin === origin && url.pathname === '/'
  } catch {
    return false
  }
}

/** Treat clients outside the worker's own DSH page as absent. */
async function pickWindow(port: NotificationClickPort): Promise<SwWindowClient | undefined> {
  const windows = await port.matchAllWindows().catch((): readonly SwWindowClient[] => [])
  let first: SwWindowClient | undefined
  for (const window of windows) {
    if (!isDshWindow(window, port.origin)) continue
    if (window.focused) return window
    first ??= window
  }
  return first
}

/** Ack is diagnostic: a failed POST must not undo a click that already reached the user. */
async function reportClick(port: NotificationClickPort, report: AckReport): Promise<void> {
  try {
    await port.postAck(report)
  } catch {
    return
  }
}

function ackReport(
  data: { readonly clickId: string; readonly deliveryId: string; readonly target: ClickTarget },
  result: AckResult,
): AckReport {
  return {
    clickId: data.clickId,
    deliveryId: data.deliveryId,
    entry: ENTRY,
    result,
    detail: data.target.kind,
    targetKind: data.target.kind,
  }
}

/**
 * Handle one `notificationclick`.
 *
 * The worker only acks outcomes it observed itself: a failed handoff or the
 * no-window/openWindow path. When a window accepted the message, the page owns
 * the ack because only it can observe `openSession`; a second ack under the
 * same click id would be ignored by the host and would record the worker's
 * delivery as the final navigation result.
 */
export async function handleNotificationClick(
  port: NotificationClickPort,
  event: SwNotificationClickEvent,
): Promise<void> {
  const data = parseClickData(event.notification.data, event.notification.tag)
  if (data === null) return
  const deepLink = notificationLink(port.origin, data.wireTarget)
  if (data.target.kind !== 'url' && data.target.kind !== 'none' && data.deepLink !== deepLink)
    return
  closeNotification(event.notification)
  if (!claimClick(data.clickId, port.now())) return
  if (data.target.kind === 'none') return

  // URL targets never become a DSH page. Open them directly in this click's
  // user activation instead of handing a later task to a page whose
  // `window.open` would be a blocked popup.
  if (data.target.kind === 'url') {
    try {
      const opened = await port.openWindow(data.target.url)
      await reportClick(port, ackReport(data, opened === null ? 'open-failed' : 'navigated'))
    } catch {
      await reportClick(port, ackReport(data, 'open-failed'))
    }
    return
  }

  const window = await pickWindow(port)
  if (window !== undefined) {
    await port.focusWindow(window).catch(() => false)
    // The page must still learn the target when focus was refused: the click
    // already happened, and the page can at least select the session.
    try {
      port.postMessage(window, {
        type: 'ddn:navigate',
        clickId: data.clickId,
        deliveryId: data.deliveryId,
        target: data.wireTarget,
      })
    } catch {
      await reportClick(port, ackReport(data, 'focus-failed'))
    }
    return
  }

  try {
    const opened = await port.openWindow(deepLink)
    await reportClick(port, ackReport(data, opened === null ? 'open-failed' : 'no-window'))
  } catch {
    await reportClick(port, ackReport(data, 'open-failed'))
  }
}
