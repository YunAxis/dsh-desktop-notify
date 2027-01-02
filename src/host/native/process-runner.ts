// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { type ChildProcess, spawn } from 'node:child_process'

/** Cap captured output from system utilities. */
export const OUTPUT_CAP = 8 * 1024

/** A process the backend may start, described as data rather than as a shell line. */
export interface ProcessRequest {
  readonly file: string
  readonly args: readonly string[]
  /** Written to stdin; `undefined` closes stdin immediately. */
  readonly stdin?: string
  readonly timeoutMs: number
}

/** Final state of one child process. */
export type ProcessOutcomeKind = 'ok' | 'exit' | 'timeout' | 'cancelled' | 'error' | 'overloaded'

/** Result of one child process, without stderr (it may quote user text). */
export interface ProcessOutcome {
  readonly kind: ProcessOutcomeKind
  readonly code: number | null
  /** Bounded stdout; registry read-back uses it. */
  readonly stdout: string
}

/** The OS boundary, injectable so tests never start platform helpers. */
export interface NativeProcessRunner {
  run(request: ProcessRequest, signal: AbortSignal): Promise<ProcessOutcome>
}

const REAP_GRACE_MS = 250

type StopKind = 'cancelled' | 'timeout' | 'error'

/** Create the `spawn`-based runner used when tests do not inject one. */
export function createSpawnRunner(): NativeProcessRunner {
  const unreaped = new Set<ChildProcess>()
  return {
    run(request: ProcessRequest, signal: AbortSignal): Promise<ProcessOutcome> {
      if (signal.aborted) return Promise.resolve(outcome('cancelled'))
      // An unresolved child still uses its process slot, even when the caller's
      // wait has expired and its pool slot has been released.
      if (unreaped.size !== 0) return Promise.resolve(outcome('overloaded'))
      let child: ChildProcess
      try {
        child = spawn(request.file, [...request.args], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch {
        return Promise.resolve(outcome('error'))
      }
      return trackChild(child, request, signal, unreaped)
    },
  }
}

function outcome(
  kind: ProcessOutcomeKind,
  code: number | null = null,
  stdout = '',
): ProcessOutcome {
  return { kind, code, stdout }
}

function stopPipes(child: ChildProcess): void {
  child.stdin?.destroy()
  child.stdout?.destroy()
  child.stderr?.destroy()
}

function trackChild(
  child: ChildProcess,
  request: ProcessRequest,
  signal: AbortSignal,
  unreaped: Set<ChildProcess>,
): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    const output = Buffer.alloc(OUTPUT_CAP)
    let length = 0
    let deadline: ReturnType<typeof setTimeout> | undefined
    let reap: ReturnType<typeof setTimeout> | undefined
    let settled = false
    let exited = false
    let stopping: StopKind | undefined

    const finish = (kind: ProcessOutcomeKind, code: number | null = null): void => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      clearTimeout(reap)
      signal.removeEventListener('abort', onAbort)
      resolve(outcome(kind, code, output.toString('utf8', 0, length)))
    }
    const stop = (kind: StopKind): void => {
      if (settled || stopping !== undefined) return
      stopping = kind
      clearTimeout(deadline)
      stopPipes(child)
      if (exited) {
        finish(kind)
        return
      }
      reap = setTimeout(() => {
        unreaped.add(child)
        child.unref()
        finish(kind)
      }, REAP_GRACE_MS)
      try {
        child.kill('SIGKILL')
      } catch {
        // A failed kill is not confirmation that the child has exited.
      }
    }
    const onAbort = (): void => stop('cancelled')
    const onExit = (code: number | null): void => {
      exited = true
      unreaped.delete(child)
      if (stopping !== undefined) finish(stopping, code)
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (length < OUTPUT_CAP) length += chunk.copy(output, length, 0, OUTPUT_CAP - length)
    })
    child.stderr?.on('data', () => undefined)
    child.stdout?.on('error', () => undefined)
    child.stderr?.on('error', () => undefined)
    // A zero exit alone cannot confirm delivery when the utility never received its input.
    child.stdin?.on('error', () => {
      if (request.stdin !== undefined) stop('error')
    })
    child.on('error', () => {
      if (child.pid !== undefined) stop('error')
      else {
        stopPipes(child)
        finish(stopping ?? 'error')
      }
    })
    child.once('exit', onExit)
    child.once('close', (code) => {
      onExit(code)
      finish(code === 0 ? 'ok' : code === null ? 'error' : 'exit', code)
    })

    deadline = setTimeout(() => stop('timeout'), request.timeoutMs)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      if (signal.aborted) onAbort()
      else if (request.stdin === undefined) child.stdin?.end()
      else child.stdin?.end(request.stdin, 'utf8')
    } catch {
      stop('error')
    }
  })
}
