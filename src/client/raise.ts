// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { CLIENT_HEADER, CLIENT_HEADER_VALUE, type Runtime } from '../shared/contract.ts'
import type { ClickTarget } from '../shared/target.ts'
import { isWindows } from './firefox-pref.ts'
import { boundedRequest, SAME_ORIGIN } from './request-policy.ts'

// Two bounded helpers with a protocol launch between them, plus transport time.
const RAISE_TIMEOUT_MS = 12_000
const WEB_RESTORE_MS = 120

function focused(): boolean {
  try {
    return document.visibilityState !== 'hidden' && document.hasFocus()
  } catch {
    return false
  }
}

function focusPage(): void {
  try {
    window.focus()
  } catch {
    // The navigation is independent of permission to take the foreground.
  }
}

/** Each renderer owns its request and its one opportunity to finish a restore. */
export function createClickFocus(
  runtime: Runtime,
  send: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
) {
  let pending: AbortController | undefined
  let retry: number | undefined
  let restoring = false
  let disposed = false

  const stopRetry = (): void => {
    restoring = false
    if (retry !== undefined) window.clearTimeout(retry)
    retry = undefined
  }
  const cancel = (): void => {
    stopRetry()
    pending?.abort()
    pending = undefined
  }
  const finishRestore = (): void => {
    if (!restoring) return
    stopRetry()
    if (!focused()) focusPage()
  }
  const shown = (): void => {
    if (runtime === 'desktop' && document.visibilityState === 'visible') finishRestore()
  }
  // Never take focus back after the user switched away during the restore.
  window.addEventListener('focus', stopRetry)
  window.addEventListener('blur', stopRetry)
  window.addEventListener('pagehide', cancel)
  document.addEventListener('visibilitychange', shown)

  const restoreDesktop = (): void => {
    if (pending) return
    const scope = new AbortController()
    pending = scope
    void boundedRequest(scope.signal, RAISE_TIMEOUT_MS, (signal) =>
      send('/dnotify/raise', {
        method: 'POST',
        headers: { [CLIENT_HEADER]: CLIENT_HEADER_VALUE },
        ...SAME_ORIGIN,
        signal,
      }),
    ).then((response) => {
      if (pending !== scope) return
      pending = undefined
      if (response?.status === 202) finishRestore()
      else stopRetry()
    })
  }

  const internal = (target: ClickTarget): boolean => {
    if (disposed) return false
    if (target.kind === 'session' || target.kind === 'page') return true
    cancel()
    return false
  }

  return {
    page(target: ClickTarget): void {
      if (!internal(target)) return
      stopRetry()
      // Use the original notification click task, before even starting fetch.
      const hidden = document.visibilityState === 'hidden'
      focusPage()
      // On Windows, Electron can report native focus while the OS foreground
      // and the visible window over the workspace both belong to another app.
      if (!hidden && focused() && !(runtime === 'desktop' && isWindows())) return
      restoring = true
      if (runtime === 'desktop') restoreDesktop()
      else retry = window.setTimeout(finishRestore, WEB_RESTORE_MS)
    },
    handoff(target: ClickTarget): void {
      // The worker or native host already asked the OS. Never launch it twice.
      if (!internal(target)) return
      stopRetry()
      if (!focused()) focusPage()
    },
    cancel,
    dispose(): void {
      disposed = true
      cancel()
      window.removeEventListener('focus', stopRetry)
      window.removeEventListener('blur', stopRetry)
      window.removeEventListener('pagehide', cancel)
      document.removeEventListener('visibilitychange', shown)
    },
  }
}
