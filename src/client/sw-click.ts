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

import type { AckReport, AckResult } from '../shared/contract.ts'
import type { ClickTarget } from '../shared/target.ts'
import { notificationLink } from './deeplink.ts'
import { closeNotification } from './notify.ts'
import { boundedRequest } from './request-policy.ts'
import { parseClickData } from './sw-message.ts'
import type { NavigateMessage, SwNotificationClickEvent, SwWindowClient } from './sw-types.ts'
import { type ReadyWindow, selectWindow } from './sw-window.ts'

/** Browser surface the worker binds; `service-worker.ts` is the only consumer. */
export interface NotificationClickPort {
  readonly origin: string
  allowed?(): boolean
  matchAllWindows(): Promise<readonly SwWindowClient[]>
  focusWindow(window: SwWindowClient): Promise<unknown>
  postMessage(recipient: ReadyWindow, message: NavigateMessage): void
  openWindow(url: string): Promise<SwWindowClient | null>
  postAck(report: AckReport): Promise<void>
  now(): number
}

/** Entrance recorded for every ack this module sends. */
const ENTRY = 'browser-sw'
const CLIENT_TIMEOUT_MS = 1_000
const OPEN_TIMEOUT_MS = 4_000
const ACK_TIMEOUT_MS = 1_500

// These browser calls have no abort parameter. Start in the current click task,
// then stop observing on timeout. A late result never triggers a second action.
async function within<T>(ms: number, start: () => Promise<T>): Promise<T | undefined> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      start(),
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } finally {
    clearTimeout(timeout)
  }
}

/** Keep the worker alive briefly for focus, without blocking the message on it. */
async function requestFocus(port: NotificationClickPort, window: SwWindowClient): Promise<void> {
  try {
    await within(CLIENT_TIMEOUT_MS, () => port.focusWindow(window))
  } catch {
    // A refused or stale window can still accept a session target.
  }
}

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

/** Only pre-dispatch selection can be superseded. Never replay a committed handoff. */
let selecting: AbortController | undefined

/** Ack is diagnostic: a failed POST must not undo a click that already reached the user. */
async function reportClick(port: NotificationClickPort, report: AckReport): Promise<void> {
  try {
    await within(ACK_TIMEOUT_MS, () => port.postAck(report))
  } catch {
    return
  }
}

async function openOnce(
  port: NotificationClickPort,
  url: string,
  success: 'no-window' | 'navigated',
): Promise<AckResult> {
  try {
    const opened = await within(OPEN_TIMEOUT_MS, () => port.openWindow(url))
    if (opened === undefined) return 'open-unconfirmed'
    // Even a successful cross-origin open resolves with no WindowClient.
    if (opened === null)
      return new URL(url).origin === port.origin ? 'open-failed' : 'open-unconfirmed'
    return success
  } catch {
    return 'open-failed'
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
  if (!event.isTrusted) return
  const data = parseClickData(event.notification.data, event.notification.tag)
  if (data === null) return
  const deepLink = notificationLink(port.origin, data.wireTarget)
  if (data.deepLink !== deepLink) return
  closeNotification(event.notification)
  if (!claimClick(data.clickId, port.now())) return
  if (data.target.kind === 'none' || port.allowed?.() === false) return
  selecting?.abort()
  selecting = undefined

  // URL targets never become a DSH page. Open them directly in this click's
  // user activation instead of handing a later task to a page whose
  // `window.open` would be a blocked popup.
  if (data.target.kind === 'url') {
    const result = await openOnce(port, data.target.url, 'navigated')
    await reportClick(port, ackReport(data, result))
    return
  }

  const current = new AbortController()
  selecting = current
  const windows = await boundedRequest(current.signal, CLIENT_TIMEOUT_MS, () =>
    port.matchAllWindows(),
  )
  const recipient = await selectWindow(windows ?? [], port.origin, current.signal)
  if (selecting === current) selecting = undefined
  if (recipient === 'blocked') return
  if (current.signal.aborted || port.allowed?.() === false) {
    recipient?.channel.close()
    return
  }
  if (recipient) {
    const focus = requestFocus(port, recipient.window)
    // The page must still learn the target when focus was refused: the click
    // already happened, and the page can at least select the session.
    try {
      port.postMessage(recipient, {
        type: 'ddn:navigate',
        clickId: data.clickId,
        deliveryId: data.deliveryId,
        target: data.wireTarget,
      })
    } catch {
      await reportClick(port, ackReport(data, 'focus-failed'))
    } finally {
      recipient.channel.close()
    }
    await focus
    return
  }

  const result = await openOnce(port, deepLink, 'no-window')
  await reportClick(port, ackReport(data, result))
}
