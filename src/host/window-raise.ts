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
import type { Launcher } from './launcher.ts'
import {
  createWin32WindowRaiser,
  type WindowRaiseResult,
  type WindowSpawnLike,
} from './native/win32-window.ts'

/** Options for the platform raiser. */
export interface WindowRaiserOptions {
  readonly platform: NodeJS.Platform
  readonly launcher: Launcher
  readonly scriptPath: string
  readonly parentPid?: number
  readonly spawn?: WindowSpawnLike
  readonly timeoutMs?: number
}

/** One platform-specific raise function. */
export interface WindowRaiser {
  raise(): Promise<WindowRaiseResult>
}

/** Build the raise function for this host. */
export function createWindowRaiser(options: WindowRaiserOptions): WindowRaiser {
  if (options.platform === 'win32') {
    const raise = createWin32WindowRaiser({
      scriptPath: options.scriptPath,
      ...(options.parentPid === undefined ? {} : { parentPid: options.parentPid }),
      ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    })
    return { raise }
  }
  return {
    async raise() {
      const result = await options.launcher.open(DESKTOP_OPEN_URL)
      return result.ok ? { ok: true } : { ok: false, reason: 'spawn-failed' }
    },
  }
}
