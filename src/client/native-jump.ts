// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import {
  type JumpBrowser,
  type JumpTarget,
  NATIVE_JUMP_WINDOW_MS,
  type NativeJumpMessage,
} from '../shared/contract.ts'
import { isFirefox, isWindows } from './firefox-pref.ts'
import type { NavigationQueue } from './navigation-queue.ts'

/** A capability hint only. The host independently authenticates the local owner stream. */
export function jumpBrowser(): JumpBrowser | undefined {
  if (
    !isWindows() ||
    typeof location === 'undefined' ||
    (location.protocol !== 'http:' && location.protocol !== 'https:') ||
    window.top !== window ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname) ||
    /\b(?:Edg|OPR|Electron)\//i.test(navigator.userAgent)
  )
    return
  if (isFirefox()) return 'firefox'
  if (/\bChrome\/\d+/.test(navigator.userAgent)) return 'chrome'
  return
}

export function createNativeJumpClient(
  browser: JumpBrowser,
  active: () => boolean,
  dispatch: NavigationQueue['dispatch'],
) {
  let current:
    | {
        marker: string
        atMs: number
        signal: AbortSignal
        cancel(): void
        open(target: JumpTarget): void
      }
    | undefined
  const clear = () => current?.cancel()

  function receive(message: NativeJumpMessage, signal: AbortSignal): void {
    const { marker, atMs } = message
    if (signal.aborted || !active()) return
    if (message.step !== 'mark') {
      if (current?.marker !== marker || current.signal !== signal || current.atMs !== atMs) return
      if (message.step === 'cancel') clear()
      else if (message.step === 'open') current.open(message.target)
      return
    }
    const deadline = atMs + NATIVE_JUMP_WINDOW_MS
    const remaining = deadline - Date.now()
    if (remaining <= 0 || remaining > NATIVE_JUMP_WINDOW_MS + 250 || !document.head) return
    clear()
    // HTML collapses trailing whitespace when reading an empty title.
    const token = `[DDN-${marker}]`
    const prefix = `${token} `
    const marked = () => document.title === token || document.title.startsWith(prefix)
    // A workspace may derive its next title from the current one (e.g. add
    // an unread count). Remove our own marker wherever the page moved it.
    const cleanTitle = () => document.title.replaceAll(prefix, '').replaceAll(token, '')
    const markTitle = () => {
      const title = cleanTitle()
      document.title = title ? prefix + title : token
    }
    let consumed = false
    let updates = 0
    const observer = new MutationObserver(() => {
      if (current !== run || consumed || marked()) return
      // A page continually rewriting its title must not start an unbounded mutation loop.
      if (++updates > 8 || Date.now() >= deadline) return clear()
      markTitle()
    })
    const visible = () => document.visibilityState === 'visible' && document.hasFocus()
    const removePrefix = () => {
      observer.disconnect()
      if (document.title.includes(token)) document.title = cleanTitle()
    }
    const hidden = () => {
      if (document.visibilityState !== 'visible') clear()
    }
    const cancel = () => {
      if (current !== run) return
      current = undefined
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      window.removeEventListener('blur', cancel)
      document.removeEventListener('visibilitychange', hidden)
      document.removeEventListener('pointerdown', cancel, true)
      document.removeEventListener('keydown', cancel, true)
      removePrefix()
    }
    const allowed = (): boolean =>
      current === run && active() && !signal.aborted && Date.now() < deadline && visible()
    const run = {
      marker,
      atMs,
      signal,
      cancel,
      open: (target: JumpTarget) => {
        if (consumed) return
        if (!allowed() || !marked()) return cancel()
        consumed = true
        removePrefix()
        dispatch(target, cancel, allowed)
      },
    }
    current = run
    const timer = setTimeout(cancel, remaining)
    signal.addEventListener('abort', cancel, { once: true })
    window.addEventListener('blur', cancel)
    document.addEventListener('visibilitychange', hidden)
    document.addEventListener('pointerdown', cancel, true)
    document.addEventListener('keydown', cancel, true)
    observer.observe(document.head, { childList: true, characterData: true, subtree: true })
    markTitle()
  }
  return { browser, receive, clear }
}
