// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { NativePipelineState } from '../shared/contract.ts'
import type { BackendResult, NotificationBackend, NotificationItem } from './native/backend.ts'

/** Failed probes retry on demand after cooldown; status never schedules a probe. */
const PROBE_RETRY_MS = 60_000
const READY = { state: 'ready', reason: null } as const
const UNCHECKED = { state: 'unchecked', reason: null } as const
const MISSING = { ok: false, reason: 'backend-missing' } as const

// These failures say nothing about whether another notification could display.
const ITEM_FAILURES = new Set(['text-empty', 'text-invalid', 'toast-overloaded', 'bus-busy'])
const BACKEND_FAILURES = new Set([
  'bus-closed',
  'bus-unavailable',
  'connect-failed',
  'disposed',
  'helper-unavailable',
  'no-address',
  'registration-failed',
  'toast-disabled',
  'toast-error',
  'unsupported-platform',
])

interface NativeObservation {
  readonly state: Exclude<NativePipelineState, 'blocked'>
  readonly reason: string | null
}

interface ProbeObservation {
  readonly result: BackendResult
  readonly atMs: number
}

async function probeBackend(backend: NotificationBackend): Promise<BackendResult> {
  try {
    return (await backend.probe())
      ? { ok: true }
      : { ok: false, reason: backend.unavailable?.() ?? 'probe-failed' }
  } catch {
    return { ok: false, reason: 'probe-failed' }
  }
}

/** A Windows probe exception is inconclusive: this intent may still try a show. */
export function isInconclusiveProbe(backend: NotificationBackend, reason: string): boolean {
  return backend.kind === 'win32-toast' && reason === 'probe-failed'
}

/** Share on-demand probes while tracking the backend's latest display evidence separately. */
export function createNativeReadiness(backend: NotificationBackend | null, now: () => number) {
  let lastProbe: ProbeObservation | undefined
  let pendingProbe: Promise<BackendResult> | undefined
  let observation: NativeObservation =
    backend === null ? { state: 'unavailable', reason: null } : UNCHECKED
  let nextOperation = 0
  let observedOperation = 0

  const observe = (operation: number, next: NativeObservation): void => {
    // A slow result from an older operation cannot overwrite newer evidence.
    if (operation < observedOperation) return
    observedOperation = operation
    observation = next
  }

  return {
    // The desktop identity can be disabled independently of legacy toasts.
    snapshot: (): NativeObservation =>
      backend?.desktopAlertsDisabled?.()
        ? { state: 'unavailable', reason: 'toast-disabled' }
        : observation,
    ensureAvailable(): Promise<BackendResult> {
      if (backend === null) return Promise.resolve(MISSING)
      if (pendingProbe !== undefined) return pendingProbe
      if (
        lastProbe !== undefined &&
        (lastProbe.result.ok || now() - lastProbe.atMs < PROBE_RETRY_MS)
      ) {
        return Promise.resolve(lastProbe.result)
      }
      const operation = ++nextOperation
      pendingProbe = probeBackend(backend)
        .then((result) => {
          lastProbe = { result, atMs: now() }
          const next = result.ok
            ? READY
            : isInconclusiveProbe(backend, result.reason)
              ? UNCHECKED
              : ({ state: 'unavailable', reason: result.reason } as const)
          observe(operation, next)
          return result
        })
        .finally(() => {
          pendingProbe = undefined
        })
      return pendingProbe
    },
    async show(item: NotificationItem): Promise<BackendResult> {
      if (backend === null) return MISSING
      const operation = ++nextOperation
      try {
        const result = await backend.show(item)
        if (result.ok) observe(operation, READY)
        else if (BACKEND_FAILURES.has(result.reason)) {
          observe(operation, { state: 'unavailable', reason: result.reason })
        } else if (!ITEM_FAILURES.has(result.reason)) {
          observe(operation, UNCHECKED)
        }
        return result
      } catch (error) {
        observe(operation, UNCHECKED)
        throw error
      }
    },
  }
}
