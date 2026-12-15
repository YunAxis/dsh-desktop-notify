// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The production child-process runner for the Windows toast backend. Every
 * call is killed on timeout or abort, and captured stdout stays bounded.
 */

import { spawn } from 'node:child_process'
import { OUTPUT_CAP } from './win32-toast-config.ts'
import type {
  ProcessOutcome,
  ProcessOutcomeKind,
  ProcessRequest,
  Win32ProcessRunner,
} from './win32-toast-types.ts'

/** Create the `spawn`-based runner used when tests do not inject one. */
export function createSpawnRunner(): Win32ProcessRunner {
  return {
    run(request: ProcessRequest, signal: AbortSignal): Promise<ProcessOutcome> {
      return new Promise<ProcessOutcome>((resolveOutcome) => {
        let settled = false
        let timedOut = false
        let stdout = ''
        let timer: ReturnType<typeof setTimeout> | undefined
        let child: ReturnType<typeof spawn>
        const finish = (kind: ProcessOutcomeKind, code: number | null): void => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          resolveOutcome({ kind, code, stdout })
        }
        const onAbort = (): void => {
          child.kill('SIGKILL')
        }
        try {
          child = spawn(request.file, [...request.args], {
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
        } catch {
          resolveOutcome({ kind: 'error', code: null, stdout: '' })
          return
        }
        timer = setTimeout(() => {
          timedOut = true
          child.kill('SIGKILL')
        }, request.timeoutMs)
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
        child.stdout?.on('data', (chunk: Buffer) => {
          if (stdout.length >= OUTPUT_CAP) return
          stdout += chunk.toString('utf8').slice(0, OUTPUT_CAP - stdout.length)
        })
        // Drained so a noisy helper cannot block on a full pipe; never logged.
        child.stderr?.on('data', () => undefined)
        child.stdin?.on('error', () => undefined)
        child.on('error', () => finish('error', null))
        child.on('close', (code) => {
          if (timedOut) finish('timeout', code)
          else if (signal.aborted) finish('cancelled', code)
          else if (code === 0) finish('ok', 0)
          else if (code === null) finish('error', null)
          else finish('exit', code)
        })
        if (request.stdin === undefined) child.stdin?.end()
        else child.stdin?.end(request.stdin, 'utf8')
      })
    },
  }
}
