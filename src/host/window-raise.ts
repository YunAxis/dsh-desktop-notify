// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Platform split for showing the DSH Desktop window.
 *
 * Windows cannot rely on protocol activation from the Host process: the fixed
 * `raise-window.ps1` helper restores the Electron main window by handle. Other
 * platforms keep the shell's `dsh://open` entrance, which the desktop main
 * process handles itself.
 */

import { DESKTOP_OPEN_URL } from './desktop.ts'
import { type Launcher, type LaunchResult, launchMayHaveEffect } from './launcher.ts'
import { createWin32WindowRaiser, type WindowSpawnLike } from './native/win32-window.ts'

/** Options for the platform raiser. */
export interface WindowRaiserOptions {
  readonly platform: NodeJS.Platform
  readonly launcher: Launcher
  readonly scriptPath: string
  readonly parentPid?: number
  readonly spawn?: WindowSpawnLike
  readonly timeoutMs?: number
  /** Test seam forwarded to the Windows helper. */
  readonly scriptExists?: () => boolean
}

/** One platform-specific raise function. */
export interface WindowRaiser {
  raise(): Promise<LaunchResult>
}

/** Build the raise function for this host. */
export function createWindowRaiser(options: WindowRaiserOptions): WindowRaiser {
  if (options.platform === 'win32') {
    const raise = createWin32WindowRaiser({
      scriptPath: options.scriptPath,
      ...(options.parentPid === undefined ? {} : { parentPid: options.parentPid }),
      ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.scriptExists === undefined ? {} : { scriptExists: options.scriptExists }),
    })
    return {
      async raise() {
        const primary = await raise()
        if (primary.ok) return primary
        // A missing or failed helper must not make the Windows path worse than
        // the previous protocol entrance; try it once as a fallback.
        let fallback: LaunchResult
        try {
          fallback = await options.launcher.open(DESKTOP_OPEN_URL)
        } catch {
          return { ok: false, reason: 'launch-error' }
        }
        // A failed fallback cannot undo a possible effect of the first attempt.
        if (fallback.ok || primary.reason === 'helper-missing') return fallback
        return launchMayHaveEffect(primary) ? primary : fallback
      },
    }
  }
  return { raise: () => options.launcher.open(DESKTOP_OPEN_URL) }
}
