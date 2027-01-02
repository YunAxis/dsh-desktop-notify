// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Open one URL with the platform launcher, without a shell.
 *
 * The command and arguments are fixed per platform; the URL is one argument,
 * never interpolated into a command string. A launcher that does not exit
 * within the deadline is killed and reported as a timeout, so a hung handler
 * cannot pin the plugin.
 */

import { posix } from 'node:path'
import { isValidUrl } from '../shared/target.ts'
import { DESKTOP_OPEN_URL } from './desktop.ts'
import { type LaunchProcessOptions, runLaunchProcess } from './native/launch-process.ts'
import { windowsRundll32Path } from './native/system-paths.ts'

/** Result of one launch attempt. */
export type LaunchResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly reason:
        | 'invalid-url'
        | 'unsupported-platform'
        | 'spawn-failed'
        | 'launch-error'
        | 'timeout'
        | 'exit'
    }

/** The launcher port. */
export interface Launcher {
  open(url: string): Promise<LaunchResult>
}

/**
 * Whether a failed launch may still have opened something.
 *
 * `invalid-url`, `unsupported-platform` and `spawn-failed` all happen before a
 * target is handed to the OS. Once the child has emitted `spawn`, an error,
 * timeout or non-zero exit may already have opened the target, so it must be
 * treated as effective.
 */
export function launchMayHaveEffect(result: LaunchResult): boolean {
  if (result.ok) return true
  return result.reason === 'launch-error' || result.reason === 'timeout' || result.reason === 'exit'
}

export type { SpawnLike } from './native/launch-process.ts'

/** Options for the platform launcher. */
export interface LauncherOptions extends LaunchProcessOptions {
  readonly platform?: NodeJS.Platform
  /** DSH Desktop starts its Node Host with the app's own Electron executable. */
  readonly execPath?: string
}

function commandFor(
  platform: NodeJS.Platform,
): { command: string; args: readonly string[] } | null {
  switch (platform) {
    case 'win32':
      // The system launcher is addressed absolutely so a `rundll32.exe` earlier
      // in `PATH` cannot be started instead.
      return { command: windowsRundll32Path(), args: ['url.dll,FileProtocolHandler'] }
    case 'linux':
      return { command: 'xdg-open', args: [] }
    case 'darwin':
      return { command: '/usr/bin/open', args: [] }
    default:
      return null
  }
}

/** A second DSH installation may own the system-wide protocol association. */
function macBundle(execPath: string): string | null {
  if (!posix.isAbsolute(execPath) || posix.normalize(execPath) !== execPath) return null
  return /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(execPath)?.[1] ?? null
}

/** Validate the schemes a click may open. */
export function isLaunchableUrl(raw: string): boolean {
  // The shell compares the raw URL literally, before interpreting any path.
  return raw === DESKTOP_OPEN_URL || raw === `${DESKTOP_OPEN_URL}/` || isValidUrl(raw)
}

export function createLauncher(options: LauncherOptions = {}): Launcher {
  const platform = options.platform ?? process.platform
  const target = commandFor(platform)
  const bundle = platform === 'darwin' ? macBundle(options.execPath ?? process.execPath) : null

  return {
    async open(raw) {
      if (!isLaunchableUrl(raw)) return { ok: false, reason: 'invalid-url' }
      if (target === null) return { ok: false, reason: 'unsupported-platform' }
      const args = bundle && raw.startsWith('dsh:') ? ['-a', bundle, raw] : [...target.args, raw]
      const result = await runLaunchProcess(target.command, args, options)
      if (!('code' in result)) return result
      return result.code === 0 ? { ok: true } : { ok: false, reason: 'exit' }
    },
  }
}
