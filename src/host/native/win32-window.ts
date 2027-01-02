// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { existsSync } from 'node:fs'
import type { LaunchResult } from '../launcher.ts'
import { type LaunchProcessOptions, runLaunchProcess } from './launch-process.ts'
import { windowsPowerShellPath } from './system-paths.ts'

export type { SpawnLike as WindowSpawnLike } from './launch-process.ts'

export type WindowRaiseResult =
  | LaunchResult
  | { readonly ok: false; readonly reason: 'helper-missing' }
  | { readonly ok: false; readonly reason: 'foreground-unconfirmed' }

export interface Win32WindowRaiserOptions extends LaunchProcessOptions {
  readonly scriptPath: string
  readonly parentPid?: number
  readonly scriptExists?: () => boolean
}

/** A second pass after shell activation can observe the window, never activate it again. */
export function createWin32WindowRaiser(options: Win32WindowRaiserOptions) {
  const parentPid = options.parentPid ?? process.ppid
  const scriptExists = options.scriptExists ?? (() => existsSync(options.scriptPath))
  // Cold Windows PowerShell startup and Add-Type can exceed two seconds.
  const launch = { ...options, timeoutMs: options.timeoutMs ?? 4_000 }
  const run = async (verifyOnly: boolean): Promise<WindowRaiseResult> => {
    if (!options.scriptPath || !scriptExists()) return { ok: false, reason: 'helper-missing' }
    if (!Number.isSafeInteger(parentPid) || parentPid < 1 || parentPid > 0xffffffff)
      return { ok: false, reason: 'spawn-failed' }
    const result = await runLaunchProcess(
      windowsPowerShellPath(),
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        options.scriptPath,
        '-ParentPid',
        String(parentPid),
        ...(verifyOnly ? ['-VerifyOnly'] : []),
      ],
      launch,
    )
    if (!('code' in result)) return result
    if (result.code === 0) return { ok: true }
    return { ok: false, reason: result.code === 4 ? 'foreground-unconfirmed' : 'exit' }
  }
  let active: Promise<WindowRaiseResult> | undefined
  return (verifyOnly = false): Promise<WindowRaiseResult> => {
    if (verifyOnly) return run(true)
    if (active) return active
    active = run(false).finally(() => {
      active = undefined
    })
    return active
  }
}
