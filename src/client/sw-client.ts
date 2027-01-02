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
import { createIdGuard } from './recent-ids.ts'
import { boundedRequest } from './request-policy.ts'
import { type ParsedNavigateMessage, parseClickData, parseNavigateMessage } from './sw-message.ts'
import { WORKER_SCOPE_PATH, WORKER_SCRIPT_PATH } from './sw-paths.ts'
import { createServiceWorkerRegistrar, type OnlineListenerTarget } from './sw-register.ts'

const READY_TIMEOUT_MS = 3_000
const INSTALL_TIMEOUT_MS = 10_000
const SHOW_TIMEOUT_MS = 5_000
const CLEANUP_TIMEOUT_MS = 1_500
const MUTE_CHECK_MS = 1_500
const HANDOFF_TIMEOUT_MS = 1_000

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
  cancelHandoff(): void
  dispose(): void
}

interface WorkerOptions {
  readonly container: WorkerContainer
  readonly origin: string
  readonly onlineTarget: OnlineListenerTarget
  readonly sound?: () => NotificationSound
  readonly onReadyChange?: (ready: boolean) => void
  readonly readiness: () => 'ready' | 'blocked' | 'unavailable'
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

function liveWorker(registration: ServiceWorkerRegistration): ServiceWorker | null {
  for (const worker of [registration.installing, registration.waiting, registration.active]) {
    if (worker && worker.state !== 'redundant') return worker
  }
  return null
}

function observeActivation(registration: ServiceWorkerRegistration, onChange: () => void) {
  let watched: ServiceWorker | null = null
  const update = (): void => {
    const next = liveWorker(registration)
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

/** One notification worker for an uncontrolled DSH page. */
export function createNotificationWorker(options: WorkerOptions): NotificationWorker {
  const { container, origin, onlineTarget, onNavigate } = options
  const scope = `${origin}${WORKER_SCOPE_PATH}`
  const script = `${origin}${WORKER_SCRIPT_PATH}`
  let registration: ServiceWorkerRegistration | null = null
  let unobserve: (() => void) | null = null
  let waiter: ActiveWait | null = null
  let finishInstall: ((installed: boolean) => void) | undefined
  let disposed = false
  let lastReady: boolean | undefined
  const lifetime = new AbortController()
  let displays = new AbortController()
  let sweep: Promise<unknown> | null = null

  const isOwnScript = (worker: ServiceWorker | null): boolean =>
    worker === null || worker.scriptURL === script
  const isOwned = (candidate: ServiceWorkerRegistration): boolean =>
    candidate.scope === scope &&
    isOwnScript(candidate.active) &&
    isOwnScript(candidate.waiting) &&
    isOwnScript(candidate.installing)

  const usable = (): ServiceWorkerRegistration | null =>
    !disposed &&
    registration?.active?.state === 'activated' &&
    typeof registration.showNotification === 'function' &&
    isOwned(registration)
      ? registration
      : null

  const checkInstall = (candidate: ServiceWorkerRegistration): void => {
    if (!finishInstall) return
    const stop = disposed || !isOwned(candidate) || candidate.active?.state === 'activated'
    if (!stop && liveWorker(candidate) !== null) return
    finishInstall(stop)
  }

  const bind = (candidate: ServiceWorkerRegistration): void => {
    if (disposed || registration === candidate || !isOwned(candidate)) return
    unobserve?.()
    registration = candidate
    unobserve = observeActivation(candidate, () => {
      if (disposed || registration !== candidate) return
      checkInstall(candidate)
      const ready = usable() !== null
      if (ready) waiter?.finish()
      if (lastReady === ready) return
      lastReady = ready
      options.onReadyChange?.(ready)
    })
  }

  const register = async (signal: AbortSignal): Promise<boolean> => {
    // getRegistration can return the broader root registration. Never use
    // that registration or replace one owned by a different script.
    const existing = await container.getRegistration(scope)
    if (signal.aborted) return false
    if (existing?.scope === scope) {
      if (!isOwned(existing)) return true
      bind(existing)
    }
    if (signal.aborted) return false
    const candidate = await container.register(script, { scope })
    // These APIs cannot be aborted. A timed-out attempt must never rebind
    // the page after a later registration has already succeeded.
    if (signal.aborted) return false
    bind(candidate)
    if (signal.aborted || registration !== candidate || candidate.active?.state === 'activated')
      return true
    // register() can resolve before the install event fails. Keep this same
    // retry attempt open until activation or the loss of every live worker.
    return new Promise<boolean>((resolve) => {
      const stop = () => finishInstall?.(false)
      finishInstall = (installed) => {
        signal.removeEventListener('abort', stop)
        finishInstall = undefined
        resolve(installed)
      }
      signal.addEventListener('abort', stop, { once: true })
      checkInstall(candidate)
    })
  }

  const registrar = createServiceWorkerRegistrar({
    onlineTarget,
    register: async () => {
      const installed = await boundedRequest(lifetime.signal, INSTALL_TIMEOUT_MS, register)
      if (!installed) throw new Error('Notification worker installation failed')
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

  // A worker can be replaced between a click and its handoff. A live page
  // must not navigate twice if the new worker receives the same event.
  const claimHandoff = createIdGuard(32)
  let waiting: MessagePort | undefined
  let handoffTimer: ReturnType<typeof setTimeout> | undefined
  const cancelHandoff = () => {
    if (!waiting) return
    waiting.onmessage = null
    waiting.close()
    waiting = undefined
    clearTimeout(handoffTimer)
    handoffTimer = undefined
  }
  const accept = (data: unknown) => {
    const parsed = parseNavigateMessage(data)
    if (parsed === null || !claimHandoff(parsed.message.clickId)) return
    onNavigate(parsed)
  }
  const onMessage = (event: MessageEvent): void => {
    const active = usable()?.active
    if (!active || !event.isTrusted || event.origin !== origin || event.source !== active) {
      return
    }
    if (event.data !== 'ddn:probe') {
      // A worker already running during an upgrade sends a direct command.
      if (options.readiness() === 'ready') accept(event.data)
      return
    }
    const channel = event.ports?.[0]
    if (!channel || event.ports.length !== 1) return
    cancelHandoff()
    const state = options.readiness()
    try {
      channel.postMessage(state)
    } catch {
      channel.close()
      return
    }
    if (state !== 'ready') {
      channel.close()
      return
    }
    // Only the active worker has the other end. A new click, pagehide,
    // withdrawal or worker replacement invalidates the pending selection.
    waiting = channel
    const deadline = Date.now() + HANDOFF_TIMEOUT_MS
    handoffTimer = setTimeout(cancelHandoff, HANDOFF_TIMEOUT_MS)
    channel.onmessage = (reply) => {
      if (waiting !== channel || !reply.isTrusted) return
      cancelHandoff()
      if (Date.now() < deadline && active === usable()?.active && options.readiness() === 'ready')
        accept(reply.data)
    }
  }

  const dismiss = async (
    current: ServiceWorkerRegistration,
    match?: { tag: string; clickId: ClickId },
    signal?: AbortSignal,
  ): Promise<void> => {
    // A late show can finish after disposal. Keep cleanup scoped to the same
    // registration and script, even when new shows are no longer allowed.
    if (current !== registration || !isOwned(current)) return
    try {
      const notifications = await current.getNotifications(match ? { tag: match.tag } : {})
      if (signal?.aborted || current !== registration || !isOwned(current)) return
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
    cancelHandoff,
    async show(delivery, enabled) {
      const { signal } = displays
      const cancelled = () => disposed || signal.aborted || enabled?.() === false
      // An unfiltered getNotifications() may include items created while its
      // response is pending. Finish or invalidate it before resuming display.
      if (sweep) await sweep
      if (cancelled()) return { shown: false, reason: 'cancelled' }
      let current = usable()
      if (current === null) {
        await waitForActive()
        current = usable()
      }
      // Shutdown invalidates both activation waits and in-flight shows. Neither
      // failure says anything about the next host's delivery lane.
      if (cancelled()) return { shown: false, reason: 'cancelled' }
      if (current === null) return { shown: false, reason: 'show-failed' }
      const { silent, onShown } = options.sound?.() ?? { silent: false }
      const clickId = makeClickId()
      const task = showDelivery(current, delivery, origin, silent, clickId)
      const result = await boundedRequest(signal, SHOW_TIMEOUT_MS, () => task)
      if (!result) {
        // A late confirmation can arrive after either timeout or withdrawal.
        // A display is never retried, including when the OS result is unknown.
        void task.then((late) => {
          if (late.shown) void dismiss(current, { tag: delivery.tag, clickId })
        })
        return { shown: false, reason: cancelled() ? 'cancelled' : 'show-failed' }
      }
      // A refusal before show is a permission result, not a failure of this lane.
      if (!result.shown && result.reason !== 'show-failed') return result
      const allowed = () => !cancelled() && notificationPermission() === 'granted'
      if (!allowed()) {
        // A successful late show can already have a replacement with the same tag.
        if (result.shown) void dismiss(current, { tag: delivery.tag, clickId })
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
      if (disposed) return
      cancelHandoff()
      displays.abort()
      displays = new AbortController()
      waiter?.finish()
      const current = usable()
      if (!current) return
      const pending = boundedRequest(displays.signal, CLEANUP_TIMEOUT_MS, (signal) =>
        dismiss(current, undefined, signal),
      )
      sweep = pending
      await pending
      if (sweep === pending) sweep = null
    },
    dispose() {
      if (disposed) return
      disposed = true
      cancelHandoff()
      lifetime.abort()
      displays.abort()
      waiter?.finish()
      unobserve?.()
      registrar.dispose()
      container.removeEventListener('message', onMessage)
    },
  }
}
