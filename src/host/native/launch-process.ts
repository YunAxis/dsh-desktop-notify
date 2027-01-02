// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { type ChildProcess, spawn } from 'node:child_process'

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: {
    readonly stdio: 'ignore'
    readonly windowsHide: boolean
    readonly env?: NodeJS.ProcessEnv
  },
) => ChildProcess

export interface LaunchProcessOptions {
  readonly spawn?: SpawnLike
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

type Completion =
  | { readonly code: number | null }
  | { readonly ok: false; readonly reason: 'spawn-failed' | 'launch-error' | 'timeout' }

const ignoreLateError = (): void => undefined

/** Desktop starts its host in Node mode. Never pass that mode on to a GUI application. */
function launchEnvironment(): { env?: NodeJS.ProcessEnv } {
  if (process.env.ELECTRON_RUN_AS_NODE === undefined) return {}
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[key]
  }
  return { env }
}

/** Launchers and window helpers have no I/O. Only the caller interprets an exit code. */
export async function runLaunchProcess(
  command: string,
  args: readonly string[],
  options: LaunchProcessOptions,
): Promise<Completion> {
  const { signal, timeoutMs = 5_000 } = options
  if (signal?.aborted) return { ok: false, reason: 'spawn-failed' }
  let child: ChildProcess
  try {
    child = (options.spawn ?? spawn)(command, args, {
      stdio: 'ignore',
      windowsHide: true,
      ...launchEnvironment(),
    })
  } catch {
    return { ok: false, reason: 'spawn-failed' }
  }
  return new Promise<Completion>((resolve) => {
    let settled = false
    let spawned = false
    const finish = (result: Completion): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      child.off('spawn', onSpawn)
      child.off('exit', onExit)
      child.off('error', onError)
      child.on('error', ignoreLateError)
      if ('reason' in result && result.reason !== 'spawn-failed') child.unref()
      resolve(result)
    }
    const onSpawn = (): void => {
      spawned = true
    }
    const onError = (): void =>
      finish({ ok: false, reason: spawned ? 'launch-error' : 'spawn-failed' })
    const onExit = (code: number | null): void => finish({ code })
    const stop = (reason: 'timeout' | 'launch-error'): void => {
      if (settled) return
      // A synchronous error from kill must not turn an uncertain launch into a retry.
      finish({ ok: false, reason })
      try {
        child.kill()
      } catch {
        // The child may have exited before the signal arrived.
      }
    }
    const abort = (): void => stop('launch-error')
    const timer = setTimeout(() => stop('timeout'), timeoutMs)
    child.once('spawn', onSpawn)
    child.once('error', onError)
    child.once('exit', onExit)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}
