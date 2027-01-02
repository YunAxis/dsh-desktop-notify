// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { WindowRaiseObservation } from '../shared/contract.ts'
import { DESKTOP_OPEN_URL } from './desktop.ts'
import { type Launcher, type LaunchResult, launchMayHaveEffect } from './launcher.ts'
import { createWin32WindowRaiser, type Win32WindowRaiserOptions } from './native/win32-window.ts'

/** A launch can have an effect without confirming that the correct window took focus. */
export type RaiseResult =
  LaunchResult | { readonly ok: false; readonly reason: 'foreground-unconfirmed' }

export interface WindowRaiserOptions extends Win32WindowRaiserOptions {
  readonly platform: NodeJS.Platform
  readonly launcher: Launcher
}

export interface WindowRaiser {
  raise(eligible?: () => boolean): Promise<RaiseResult>
  readonly last?: WindowRaiseObservation | undefined
}

const always = (): boolean => true
const authorized = (check: () => boolean): boolean => {
  try {
    return check()
  } catch {
    return false
  }
}
const UNCONFIRMED = { ok: false, reason: 'foreground-unconfirmed' } as const
const INTERRUPTED = { ok: false, reason: 'launch-error' } as const

/** Share the complete transaction, including the OS fallback and its read-only check. */
export function createWindowRaiser(options: WindowRaiserOptions): WindowRaiser {
  const { launcher, signal } = options
  let last: WindowRaiseObservation | undefined
  let path: WindowRaiseObservation['path'] = 'window'
  const helper = options.platform === 'win32' ? createWin32WindowRaiser(options) : undefined
  // One click may lose its permission while another still needs the same
  // restore. Every new OS action requires at least one live caller.
  const callers = new Set<() => boolean>()
  const stopped = (): boolean => {
    if (signal?.aborted) return true
    for (const check of callers) if (authorized(check)) return false
    return true
  }
  const openShell = async (): Promise<LaunchResult> => {
    path = 'shell'
    try {
      return await launcher.open(DESKTOP_OPEN_URL)
    } catch {
      return INTERRUPTED
    }
  }
  const run = async (): Promise<RaiseResult> => {
    path = 'window'
    if (stopped()) return { ok: false, reason: 'spawn-failed' }
    if (!helper) return openShell()
    const primary = await helper()
    if (primary.ok) return primary
    if (stopped()) return INTERRUPTED
    const fallback = await openShell()
    if (stopped()) return INTERRUPTED
    if (fallback.ok) {
      // A successful protocol dispatch can mean a different installation
      // accepted the URI. Only this host's Electron owner can confirm focus.
      if (primary.reason === 'helper-missing') return UNCONFIRMED
      const verified = await helper(true)
      return verified.ok ? verified : UNCONFIRMED
    }
    if (primary.reason === 'helper-missing') return fallback
    if (primary.reason === 'foreground-unconfirmed') return UNCONFIRMED
    return launchMayHaveEffect(primary) ? primary : fallback
  }

  let active: Promise<RaiseResult> | undefined
  return {
    get last() {
      return last
    },
    raise(eligible = always) {
      if (!authorized(eligible)) return Promise.resolve({ ok: false, reason: 'spawn-failed' })
      callers.add(eligible)
      active ??= run()
        .then((outcome) => {
          const result = outcome.ok
            ? helper
              ? 'foreground'
              : 'requested'
            : outcome.reason === 'foreground-unconfirmed'
              ? 'unconfirmed'
              : 'failed'
          last = { path, result, atMs: Date.now() }
          return outcome
        })
        .finally(() => {
          callers.clear()
          active = undefined
        })
      return active
    },
  }
}
