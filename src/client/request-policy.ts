// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** Same-origin cookies do not restrict where a redirect can replay a request body. */
export const SAME_ORIGIN = {
  mode: 'same-origin',
  credentials: 'same-origin',
  redirect: 'error',
  cache: 'no-store',
  referrerPolicy: 'origin',
} as const satisfies RequestInit

/** Bound both fetch and body parsing, even for requests that ignore abort. */
export function boundedRequest<T>(
  lifetime: AbortSignal,
  timeoutMs: number,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  if (lifetime.aborted) return Promise.resolve(null)
  const controller = new AbortController()
  return new Promise((resolve) => {
    const settle = (value: T | null) => {
      clearTimeout(timeout)
      lifetime.removeEventListener('abort', cancel)
      resolve(value)
    }
    const cancel = () => {
      controller.abort()
      settle(null)
    }
    const timeout = setTimeout(cancel, timeoutMs)
    lifetime.addEventListener('abort', cancel, { once: true })
    const finish = (value: T | null) => {
      if (!controller.signal.aborted) settle(value)
    }
    try {
      request(controller.signal).then(finish, () => finish(null))
    } catch {
      finish(null)
    }
  })
}

/** A retry must not outlive the host request that authorized it. */
export function waitForRetry(signal: AbortSignal, delayMs: number): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, delayMs)
    signal.addEventListener('abort', done, { once: true })
  })
}
