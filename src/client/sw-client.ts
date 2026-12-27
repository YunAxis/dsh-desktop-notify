// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { Delivery } from '../shared/contract.ts'
import { type ClickId, makeClickId } from '../shared/ids.ts'
import type { NotificationSound } from './notification-sound.ts'
import {
  closeNotification,
  notificationPermission,
  type ShowResult,
  showDelivery,
} from './notify.ts'
import { type ParsedNavigateMessage, parseClickData, parseNavigateMessage } from './sw-message.ts'
import { WORKER_SCOPE_PATH, WORKER_SCRIPT_PATH } from './sw-paths.ts'
import { createServiceWorkerRegistrar, type OnlineListenerTarget } from './sw-register.ts'

const READY_TIMEOUT_MS = 3_000
const MUTE_CHECK_MS = 1_500

type WorkerContainer = Pick<
  ServiceWorkerContainer,
  'register' | 'getRegistration' | 'addEventListener' | 'removeEventListener'
>

export interface NotificationWorker {
  show(
    delivery: Delivery,
    enabled?: () => boolean,
  ): Promise<ShowResult | { readonly shown: false; readonly reason: 'cancelled' }>
  closeNotifications(): Promise<void>
  dispose(): void
}

interface WorkerOptions {
  readonly container: WorkerContainer
  readonly origin: string
  readonly onlineTarget: OnlineListenerTarget
  readonly sound?: () => NotificationSound
  readonly onNavigate: (parsed: ParsedNavigateMessage) => void
}

interface ActiveWait {
  readonly promise: Promise<void>
  finish(): void
}

// showNotification resolves without a Notification. A tag can be reused, so
// only the exact instance that was just shown can confirm a muted display.
async function confirmSilent(
  registration: ServiceWorkerRegistration,
  tag: string,
  clickId: ClickId,
  play: () => void,
): Promise<void> {
  const deadline = Date.now() + MUTE_CHECK_MS
  try {
    const items = await registration.getNotifications({ tag })
    if (Date.now() >= deadline || items.length !== 1) return
    const item = items[0]
    if (
      item?.tag === tag &&
      item.silent === true &&
      parseClickData(item.data, tag)?.clickId === clickId
    )
      play()
  } catch {
    // Readback is optional and must not turn display success into a retry.
  }
}

function observeActivation(registration: ServiceWorkerRegistration, onChange: () => void) {
  let watched: ServiceWorker | null = null
  const update = (): void => {
    const next = registration.installing ?? registration.waiting ?? registration.active
    if (next !== watched) {
      watched?.removeEventListener('statechange', update)
      watched = next
      watched?.addEventListener('statechange', update)
    }
    onChange()
  }
  registration.addEventListener('updatefound', update)
  update()
  return () => {
    registration.removeEventListener('updatefound', update)
    watched?.removeEventListener('statechange', update)
  }
}

/** One worker fallback for an uncontrolled DSH page. */
export function createNotificationWorker(options: WorkerOptions): NotificationWorker {
  const { container, origin, onlineTarget, onNavigate } = options
  const scope = `${origin}${WORKER_SCOPE_PATH}`
  const script = `${origin}${WORKER_SCRIPT_PATH}`
  let registration: ServiceWorkerRegistration | null = null
  let unobserve: (() => void) | null = null
  let waiter: ActiveWait | null = null
  let disposed = false
  let generation = 0

  const isOwnScript = (worker: ServiceWorker | null): boolean =>
    worker === null || worker.scriptURL === script
  const isOwned = (candidate: ServiceWorkerRegistration): boolean =>
    candidate.scope === scope &&
    isOwnScript(candidate.active) &&
    isOwnScript(candidate.waiting) &&
    isOwnScript(candidate.installing)

  const usable = (): ServiceWorkerRegistration | null =>
    !disposed && registration?.active?.state === 'activated' && isOwned(registration)
      ? registration
      : null

  const bind = (candidate: ServiceWorkerRegistration): void => {
    if (disposed || registration === candidate || !isOwned(candidate)) return
    unobserve?.()
    registration = candidate
    unobserve = observeActivation(candidate, () => {
      if (usable() !== null) waiter?.finish()
    })
  }

  const registrar = createServiceWorkerRegistrar({
    onlineTarget,
    register: async () => {
      // getRegistration can return the broader root registration. Never use
      // that registration or replace one owned by a different script.
      const existing = await container.getRegistration(scope)
      if (disposed) return
      if (existing?.scope === scope) {
        if (!isOwned(existing)) return
        bind(existing)
      }
      bind(await container.register(script, { scope }))
    },
  })

  const waitForActive = (): Promise<void> => {
    if (waiter !== null) return waiter.promise
    let resolve: () => void = () => undefined
    const promise = new Promise<void>((finish) => {
      resolve = finish
    })
    const finish = (): void => {
      clearTimeout(timer)
      waiter = null
      resolve()
    }
    const timer = setTimeout(finish, READY_TIMEOUT_MS)
    waiter = { promise, finish }
    return promise
  }

  const onMessage = (event: MessageEvent): void => {
    const active = usable()?.active
    if (
      active === undefined ||
      !event.isTrusted ||
      event.origin !== origin ||
      event.source !== active
    ) {
      return
    }
    const parsed = parseNavigateMessage(event.data)
    if (parsed !== null) onNavigate(parsed)
  }

  const dismiss = async (
    current: ServiceWorkerRegistration,
    match?: { tag: string; clickId: ClickId },
  ): Promise<void> => {
    try {
      const notifications = await current.getNotifications(match ? { tag: match.tag } : {})
      if (usable() !== current) return
      for (const notification of notifications) {
        if (match && notification.tag !== match.tag) continue
        const data = parseClickData(notification.data, notification.tag)
        if (!data || (match && data.clickId !== match.clickId)) continue
        closeNotification(notification)
      }
    } catch {
      // Closing persistent notifications is best-effort.
    }
  }

  container.addEventListener('message', onMessage)
  registrar.start()

  return {
    async show(delivery, enabled) {
      const before = generation
      let current = usable()
      if (!disposed && current === null) {
        await waitForActive()
        current = usable()
      }
      // Shutdown invalidates both activation waits and in-flight shows. Neither
      // failure says anything about the next host's delivery lane.
      if (before !== generation) return { shown: false, reason: 'cancelled' }
      if (current === null || enabled?.() === false) return { shown: false, reason: 'show-failed' }
      const { silent, onShown } = options.sound?.() ?? { silent: false }
      const clickId = makeClickId()
      const result = await showDelivery(current, delivery, origin, silent, clickId)
      // A refusal before show is a permission result, not a failure of this lane.
      if (!result.shown && result.reason !== 'show-failed') return result
      const allowed = () =>
        before === generation && enabled?.() !== false && notificationPermission() === 'granted'
      if (!allowed()) {
        // A successful late show can already have a replacement with the same tag.
        if (result.shown && usable() === current)
          void dismiss(current, { tag: delivery.tag, clickId })
        return { shown: false, reason: 'cancelled' }
      }
      if (result.shown && silent && onShown && usable() === current) {
        void confirmSilent(current, delivery.tag, clickId, () => {
          if (usable() === current && allowed()) onShown()
        })
      }
      return result
    },
    async closeNotifications() {
      generation += 1
      waiter?.finish()
      const current = usable()
      if (current !== null) await dismiss(current)
    },
    dispose() {
      if (disposed) return
      disposed = true
      waiter?.finish()
      unobserve?.()
      registrar.dispose()
      container.removeEventListener('message', onMessage)
    },
  }
}
