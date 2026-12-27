// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Ask the host to show the DSH Desktop window.
 *
 * Electron hides the window on close, so a notification click can select the
 * session while the window stays invisible. The page asks the host to run its
 * platform raise entrance before it navigates. The request is diagnostic: a
 * failure must not delay or cancel the navigation itself.
 */

import { CLIENT_HEADER, CLIENT_HEADER_VALUE, type Runtime } from '../shared/contract.ts'
import { SAME_ORIGIN } from './request-policy.ts'
import { detectRuntime } from './runtime.ts'

/** Injectable surface for tests. */
export interface RaiseOptions {
  readonly runtime?: Runtime
  readonly hasFocus?: () => boolean
  readonly send?: (url: string, init: RequestInit) => Promise<unknown>
}

const RAISE_TIMEOUT_MS = 9_000

let raising = false

/** Raise the desktop window once; no-op on web, a focused window, or a failed request. */
export function raiseDesktopWindow(options: RaiseOptions = {}): void {
  const runtime = options.runtime ?? detectRuntime(location)
  if (runtime !== 'desktop') return
  const hasFocus = options.hasFocus ?? (() => document.hasFocus())
  const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
  if (hasFocus() && !hidden) return
  if (raising) return
  raising = true
  const done = (): void => {
    raising = false
  }
  const send = options.send ?? ((url, init) => fetch(url, init))
  try {
    void Promise.resolve(
      send('/dnotify/raise', {
        method: 'POST',
        headers: { [CLIENT_HEADER]: CLIENT_HEADER_VALUE },
        ...SAME_ORIGIN,
        signal: AbortSignal.timeout(RAISE_TIMEOUT_MS),
      }),
    )
      .catch(() => undefined)
      .finally(done)
  } catch {
    done()
    // A host without fetch or abort support only loses the raise request.
  }
}
