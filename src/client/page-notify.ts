// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Page-level notifications.
 *
 * A notification created by the page keeps the click handler in the page, so
 * the page can request focus in the click task. The OS and browser still
 * decide whether to restore or foreground the window.
 * Desktop browsers prefer this path. Mobile browsers use the worker directly.
 */

import type { Delivery } from '../shared/contract.ts'
import { type ClickId, makeClickId } from '../shared/ids.ts'
import type { NotificationSound } from './notification-sound.ts'
import {
  closeNotification,
  notificationPermission,
  permissionFailure,
  type ShowFailure,
} from './notify.ts'

/** Why a page notification was not created. */
export type PageNotificationFailure = ShowFailure

/** Whether a failed page show means the page lane should step aside for now. */
export function pageLaneUnavailable(reason: PageNotificationFailure): boolean {
  return reason === 'show-failed' || reason === 'unsupported'
}

/** Result of one page-notification attempt. */
export type PageNotificationResult =
  | { readonly shown: true; readonly clickId: ClickId }
  | { readonly shown: false; readonly reason: PageNotificationFailure }

/** The slice of `Notification` this module drives. */
export interface NotificationLike {
  close(): void
  readonly silent?: boolean | null
  onshow: (() => void) | null
  onclick: ((event: Pick<Event, 'isTrusted'>) => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
}

/** Constructor shape, injectable for tests. */
export type PageNotificationCtor = new (
  title: string,
  options: { readonly body: string; readonly tag: string; readonly silent: boolean },
) => NotificationLike

/** Permission source, injectable for tests. */
export type PermissionSource = typeof notificationPermission

/** Options of the page notifier. */
export interface PageNotifierOptions {
  readonly ctor?: PageNotificationCtor
  readonly permission?: PermissionSource
  readonly sound?: () => NotificationSound
  readonly focus: (target: Delivery['target']) => void
  readonly onShowError?: (delivery: Delivery) => void
  readonly onActivate: (delivery: Delivery, clickId: ClickId) => void
  readonly maxActive?: number
}

/** The page-level notification port. */
export interface PageNotifier {
  show(delivery: Delivery): PageNotificationResult
  closeAll(): void
  readonly active: number
}

const DEFAULT_MAX_ACTIVE = 32

/** Create the page notifier for one page life. */
export function createPageNotifier(options: PageNotifierOptions): PageNotifier {
  const active = new Map<ClickId, NotificationLike>()
  const maxActive = options.maxActive ?? DEFAULT_MAX_ACTIVE
  const permission = options.permission ?? notificationPermission

  const forget = (clickId: ClickId, notification: NotificationLike): void => {
    notification.onshow = null
    notification.onclick = null
    notification.onclose = null
    notification.onerror = null
    active.delete(clickId)
  }

  const dismiss = (clickId: ClickId, notification: NotificationLike): void => {
    forget(clickId, notification)
    closeNotification(notification)
  }

  return {
    show(delivery) {
      const state = permission()
      if (state !== 'granted') return { shown: false, reason: permissionFailure(state) }
      let notification: NotificationLike
      const clickId = makeClickId()
      const { silent, onShown } = options.sound?.() ?? { silent: false }
      try {
        const ctor =
          options.ctor ??
          (typeof Notification === 'undefined'
            ? undefined
            : (Notification as unknown as PageNotificationCtor))
        if (ctor === undefined) return { shown: false, reason: 'unsupported' }
        notification = new ctor(delivery.title, {
          body: delivery.body,
          tag: delivery.tag,
          silent,
        })
      } catch {
        return { shown: false, reason: 'show-failed' }
      }

      if (active.size >= maxActive) {
        const oldest = active.entries().next()
        if (!oldest.done) dismiss(...oldest.value)
      }
      active.set(clickId, notification)
      // A constructor can succeed and then report a display error asynchronously.
      // Once the browser has reported a show, never send the same item again.
      let displayed = false
      notification.onshow = () => {
        if (displayed || active.get(clickId) !== notification) return
        displayed = true
        notification.onshow = null
        if (!silent || !onShown) return
        try {
          if (notification.silent === true && permission() === 'granted') onShown()
        } catch {
          // An unknown mute state must not add a second sound.
        }
      }
      notification.onclick = (event) => {
        if (event?.isTrusted !== true || active.get(clickId) !== notification) return
        // Same order as the proven page-notification path: close the system
        // notification, then focus the page from its click task.
        dismiss(clickId, notification)
        if (permission() !== 'granted') return
        try {
          options.focus(delivery.target)
        } catch {
          // A denied focus request must not consume the user's navigation.
        }
        options.onActivate(delivery, clickId)
      }
      notification.onclose = () => forget(clickId, notification)
      notification.onerror = () => {
        if (active.get(clickId) !== notification) return
        forget(clickId, notification)
        if (!displayed && permission() === 'granted') options.onShowError?.(delivery)
      }
      return { shown: true, clickId }
    },
    closeAll() {
      for (const [clickId, notification] of active) dismiss(clickId, notification)
    },
    get active() {
      return active.size
    },
  }
}
