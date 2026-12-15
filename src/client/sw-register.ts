// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Service worker registration with a capped retry ladder.
 *
 * Registration races a host restart: a 502 at load time must not disable the
 * worker fallback for the life of the page. A failed attempt schedules the next
 * one with the current delay, each consecutive failure doubles it, and a
 * success resets it. `online` resets the ladder and retries a pending timer
 * immediately. `dispose` cancels a pending timer and stops listening.
 */

const INITIAL_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000

/** The part of `window` the registrar uses; tests pass a plain fake. */
export interface OnlineListenerTarget {
  addEventListener(type: 'online', listener: () => void): void
  removeEventListener(type: 'online', listener: () => void): void
}

export interface ServiceWorkerRegistrarOptions {
  readonly register: () => Promise<unknown>
  readonly onlineTarget: OnlineListenerTarget
}

export interface ServiceWorkerRegistrar {
  /** Begin registering; calling it again after dispose is a no-op. */
  start(): void
  /** Stop retrying, cancel a pending timer, and remove the online listener. */
  dispose(): void
}

export function createServiceWorkerRegistrar(
  options: ServiceWorkerRegistrarOptions,
): ServiceWorkerRegistrar {
  let timer: ReturnType<typeof setTimeout> | null = null
  let delayMs = INITIAL_RETRY_MS
  let disposed = false
  let started = false

  const scheduleRetry = (): void => {
    if (disposed || timer !== null) return
    const wait = delayMs
    timer = setTimeout(() => {
      timer = null
      attempt()
    }, wait)
    delayMs = Math.min(delayMs * 2, MAX_RETRY_MS)
  }

  const onFailure = (): void => {
    scheduleRetry()
  }

  const attempt = (): void => {
    if (disposed) return
    let pending: Promise<unknown>
    try {
      pending = options.register()
    } catch {
      scheduleRetry()
      return
    }
    pending.then(
      () => {
        if (!disposed) delayMs = INITIAL_RETRY_MS
      },
      () => {
        onFailure()
      },
    )
  }

  const onOnline = (): void => {
    delayMs = INITIAL_RETRY_MS
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
      attempt()
    }
  }

  return {
    start(): void {
      if (disposed || started) return
      started = true
      options.onlineTarget.addEventListener('online', onOnline)
      attempt()
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (started) options.onlineTarget.removeEventListener('online', onOnline)
    },
  }
}
