// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { PagePermission } from '../shared/contract.ts'

export type PermissionState = PagePermission

type Listener = (state: PermissionState) => void

interface PermissionWatcher {
  readonly subscribe: (listener: Listener) => () => void
  readonly refresh: () => PermissionState
}

const watchers = new WeakMap<Document, PermissionWatcher>()
const pendingRequests = new WeakMap<Document, Promise<PermissionState>>()

/** `Notification` can be present but misleading on insecure HTTP origins. */
export function readPermissionState(): PermissionState {
  if (typeof window !== 'undefined' && window.isSecureContext === false) return 'insecure'
  if (typeof Notification === 'undefined') return 'unsupported'
  const { permission } = Notification
  return permission === 'granted' || permission === 'denied' ? permission : 'default'
}

function notify(listener: Listener, state: PermissionState): void {
  try {
    listener(state)
  } catch {
    // A faulty consumer cannot prevent others from observing a revocation.
  }
}

function createWatcher(win: Window, doc: Document): PermissionWatcher {
  const subscriptions = new Set<{ readonly listener: Listener }>()
  let current = readPermissionState()
  let active = true
  let offStatus: (() => void) | undefined

  function publish(state: PermissionState): void {
    current = state
    for (const subscription of [...subscriptions]) {
      if (current !== state) break
      if (subscriptions.has(subscription)) notify(subscription.listener, state)
    }
  }

  function refresh(): PermissionState {
    const live = readPermissionState()
    if (active && live !== current) publish(live)
    return current
  }

  async function bindPermissionStatus(): Promise<void> {
    try {
      const status = await navigator.permissions?.query({ name: 'notifications' })
      if (!active || status === undefined) return
      status.addEventListener('change', refresh)
      offStatus = () => status.removeEventListener('change', refresh)
      refresh()
    } catch {
      // Browsers without this Permissions API descriptor use the page events.
    }
  }

  win.addEventListener('focus', refresh)
  win.addEventListener('pageshow', refresh)
  doc.addEventListener('visibilitychange', refresh)
  if (current !== 'insecure' && current !== 'unsupported') void bindPermissionStatus()

  return {
    refresh,
    subscribe(listener) {
      const subscription = { listener }
      subscriptions.add(subscription)
      const live = readPermissionState()
      if (live === current) notify(listener, current)
      else publish(live)
      return () => {
        if (!subscriptions.delete(subscription) || subscriptions.size !== 0) return
        active = false
        offStatus?.()
        doc.removeEventListener('visibilitychange', refresh)
        win.removeEventListener('pageshow', refresh)
        win.removeEventListener('focus', refresh)
        watchers.delete(doc)
      }
    },
  }
}

/** One event-driven watcher per page, with an immediate live snapshot for each subscriber. */
export function watchPermission(listener: Listener): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    notify(listener, readPermissionState())
    return () => undefined
  }
  let watcher = watchers.get(document)
  if (watcher === undefined) {
    watcher = createWatcher(window, document)
    watchers.set(document, watcher)
  }
  return watcher.subscribe(listener)
}

function requestForPage(doc: Document): Promise<PermissionState> {
  const pending = pendingRequests.get(doc)
  if (pending !== undefined) return pending

  const settle = (): PermissionState => {
    pendingRequests.delete(doc)
    return watchers.get(doc)?.refresh() ?? readPermissionState()
  }
  try {
    // Start synchronously within the user's gesture. The eventual result can
    // be older than the current permission, so it only wakes the watcher.
    const request = Notification.requestPermission().then(settle, settle)
    pendingRequests.set(doc, request)
    return request
  } catch {
    return Promise.resolve(settle())
  }
}

/** Only user-gesture handlers call this; settled/blocked states never ask again. */
export function requestNotificationPermission(): Promise<PermissionState> {
  if (typeof document === 'undefined') return Promise.resolve(readPermissionState())
  const current = watchers.get(document)?.refresh() ?? readPermissionState()
  return current === 'default' ? requestForPage(document) : Promise.resolve(current)
}
