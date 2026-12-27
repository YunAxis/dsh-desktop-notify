// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Show the DSH Desktop window from the Host process on Windows.
 *
 * Electron hides its window when the user closes it. A renderer focus call
 * cannot show a hidden window, and the registered `dsh://open` protocol does
 * not reliably reach the owning process when it is launched from the Host's
 * job object. The fixed PowerShell helper instead enumerates the windows of
 * the Electron parent process and restores the largest Chrome widget window
 * with `ShowWindow`; it never opens a URL or accepts user input.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { LaunchResult } from '../launcher.ts'
import { windowsPowerShellPath } from './system-paths.ts'

/** Result of one window raise. */
export type WindowRaiseResult =
  LaunchResult | { readonly ok: false; readonly reason: 'helper-missing' }

/** Spawn shape used by tests. */
export type WindowSpawnLike = (
  command: string,
  args: readonly string[],
  options: { readonly stdio: 'ignore'; readonly windowsHide: boolean },
) => ChildProcess

/** Construction seam for the Windows raise helper. */
export interface Win32WindowRaiserOptions {
  readonly scriptPath: string
  readonly parentPid?: number
  readonly spawn?: WindowSpawnLike
  readonly timeoutMs?: number
  /** Test seam; production checks the packaged asset on disk. */
  readonly scriptExists?: () => boolean
}

/** Build the Windows-only raise function. */
export function createWin32WindowRaiser(
  options: Win32WindowRaiserOptions,
): () => Promise<WindowRaiseResult> {
  const spawnImpl = options.spawn ?? spawn
  const timeoutMs = options.timeoutMs ?? 8_000
  const scriptExists = options.scriptExists ?? (() => existsSync(options.scriptPath))
  let inFlight: Promise<WindowRaiseResult> | undefined
  const run = (): Promise<WindowRaiseResult> => {
    if (options.scriptPath.length === 0 || !scriptExists()) {
      return Promise.resolve({ ok: false, reason: 'helper-missing' })
    }
    const parentPid = options.parentPid ?? process.ppid
    let child: ChildProcess
    try {
      child = spawnImpl(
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
        ],
        { stdio: 'ignore', windowsHide: true },
      )
    } catch {
      return Promise.resolve({ ok: false, reason: 'spawn-failed' })
    }
    return new Promise<WindowRaiseResult>((resolve) => {
      let settled = false
      let spawned = false
      const finish = (result: WindowRaiseResult): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      child.once('spawn', () => {
        spawned = true
      })
      const timer = setTimeout(() => {
        finish({ ok: false, reason: 'timeout' })
        try {
          child.kill()
        } catch {
          // Cleanup must not make an uncertain launch eligible for retry.
        }
      }, timeoutMs)
      child.once('error', () => {
        finish({ ok: false, reason: spawned ? 'launch-error' : 'spawn-failed' })
      })
      child.once('exit', (code) => {
        finish(code === 0 ? { ok: true } : { ok: false, reason: 'exit' })
      })
    })
  }
  return () => {
    if (inFlight !== undefined) return inFlight
    inFlight = run().finally(() => {
      inFlight = undefined
    })
    return inFlight
  }
}
