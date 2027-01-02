// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Presenting one delivery as a browser notification.
 *
 * The page shows the notification through the worker registration so the click
 * is delivered to `notificationclick` even when the page is gone. This module
 * only decides whether the browser is allowed to show anything and packs the
 * click data; the host owns the text.
 */

import type { Delivery } from '../shared/contract.ts'
import { makeClickId } from '../shared/ids.ts'
import { encodeTarget } from '../shared/target.ts'
import { notificationLink } from './deeplink.ts'
import type { NotificationClickData } from './sw-types.ts'

/** Why a delivery produced no system notification. */
export type ShowFailure = 'permission-denied' | 'permission-default' | 'unsupported' | 'show-failed'

/** Outcome of one presentation attempt. */
export type ShowResult =
  { readonly shown: true } | { readonly shown: false; readonly reason: ShowFailure }

/**
 * The options this plugin sets.
 *
 * TS 7.1's DOM library omits `renotify` from `NotificationOptions` although
 * the Notification API defines it on the same dictionary, so the shape is
 * declared here; a real `ServiceWorkerRegistration` still satisfies
 * {@link NotificationRegistration}.
 */
export interface ShowNotificationOptions {
  readonly body: string
  readonly tag: string
  readonly data: NotificationClickData
  readonly renotify: boolean
  readonly silent: boolean
}

/** The slice of `ServiceWorkerRegistration` used here. */
export interface NotificationRegistration {
  showNotification(title: string, options: ShowNotificationOptions): Promise<void>
}

type Permission = 'granted' | 'denied' | 'default' | 'unsupported'

/** A platform close failure must not interrupt a click or the rest of a batch. */
export function closeNotification(notification: Pick<Notification, 'close'>): void {
  try {
    notification.close()
  } catch {
    // Dismissal is best-effort.
  }
}

export function notificationPermission(): Permission {
  try {
    if (typeof Notification === 'undefined') return 'unsupported'
    const permission = Notification.permission
    return permission === 'granted' || permission === 'denied' ? permission : 'default'
  } catch {
    // Storage or embedding policy can deny the getter itself. Do not prompt.
    return 'unsupported'
  }
}

export function permissionFailure(state: Exclude<Permission, 'granted'>): ShowFailure {
  switch (state) {
    case 'denied':
      return 'permission-denied'
    case 'default':
      return 'permission-default'
    case 'unsupported':
      return 'unsupported'
  }
}

/**
 * Show one delivery, or report why the browser would not.
 *
 * Permission is read, never requested: a browser prompt needs a user gesture
 * and this runs from the delivery stream. A delivery is refused before the
 * notification API is touched, so callers can surface the reason without
 * guarding the call themselves.
 */
export async function showDelivery(
  registration: NotificationRegistration,
  delivery: Delivery,
  origin: string,
  silent = false,
  clickId = makeClickId(),
): Promise<ShowResult> {
  const state = notificationPermission()
  if (state !== 'granted') return { shown: false, reason: permissionFailure(state) }

  try {
    const target = encodeTarget(delivery.target)
    const data: NotificationClickData = {
      deliveryId: delivery.deliveryId,
      clickId,
      target,
      deepLink: notificationLink(origin, target),
    }
    await registration.showNotification(delivery.title, {
      // The host truncates in Unicode code points; cutting again here would
      // re-measure already-shortened text and could split a surrogate pair.
      body: delivery.body,
      // The host owns the tag (`ddn:<deliveryId>`), so a re-sent delivery
      // replaces the same system notification instead of stacking.
      tag: delivery.tag,
      data,
      renotify: false,
      silent,
    })
    return { shown: true }
  } catch {
    return { shown: false, reason: 'show-failed' }
  }
}
