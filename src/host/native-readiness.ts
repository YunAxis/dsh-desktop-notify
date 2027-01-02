// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { NativePipelineState, PagePipelineDiagnostics } from '../shared/contract.ts'
import {
  type BackendResult,
  type NotificationBackend,
  type NotificationItem,
  type RefreshBody,
  WITHDRAWN,
} from './native/backend.ts'

/** Failed probes retry on demand after cooldown; status never schedules a probe. */
const PROBE_RETRY_MS = 60_000
const READY = { state: 'ready', reason: null } as const
const UNCHECKED = { state: 'unchecked', reason: null } as const
const MISSING = { ok: false, reason: 'backend-missing' } as const

// These failures say nothing about whether another notification could display.
const ITEM_FAILURES = new Set([
  WITHDRAWN.reason,
  'text-empty',
  'text-invalid',
  'toast-overloaded',
  'helper-busy',
  'bus-busy',
])
const BACKEND_FAILURES = new Set([
  'bus-closed',
  'bus-unavailable',
  'connect-failed',
  'disposed',
  'helper-unavailable',
  'helper-failed',
  'helper-timeout',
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
  readonly operation: number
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

/** Describe the best available gesture; a registered handler is not an OS click receipt. */
export function desktopClick(
  backend: NotificationBackend | null,
): PagePipelineDiagnostics['desktopClick'] {
  const click = backend?.clickStatus?.()
  if (backend?.kind === 'macos-osascript') return 'display'
  if (backend?.kind === 'linux-dbus') {
    if (click === 'ready') return 'action'
    if (click === 'unsupported') return 'display'
  } else if (backend?.kind === 'win32-toast') {
    if (backend.desktopActionReady?.()) return 'action'
    // The first eligible action registers on demand. Describe the gesture
    // conditionally without treating pending registration as a successful probe.
    if (click === 'ready' || click === 'pending') return 'button'
    if (click === 'failed' || click === 'unsupported') {
      return backend.launchStatus?.() === 'available' ? 'window' : 'display'
    }
  }
  return undefined
}

/** Share on-demand probes while tracking the backend's latest display evidence separately. */
export function createNativeReadiness(
  backend: NotificationBackend | null,
  now: () => number = () => performance.now(),
) {
  let lastProbe: ProbeObservation | undefined
  let pendingProbe: Promise<BackendResult> | undefined
  let observation: NativeObservation =
    backend === null ? { state: 'unavailable', reason: null } : UNCHECKED
  let nextOperation = 0
  let observedOperation = 0
  let preferAfter = Number.NEGATIVE_INFINITY
  const lostService = () => backend?.kind === 'linux-dbus' && backend.clickStatus?.() === 'pending'

  const observe = (operation: number, next: NativeObservation): void => {
    // A slow result from an older operation cannot overwrite newer evidence.
    if (operation < observedOperation) return
    observedOperation = operation
    observation = next
  }

  return {
    snapshot: (): NativeObservation =>
      backend?.desktopAlertsDisabled?.()
        ? { state: 'unavailable', reason: 'toast-disabled' }
        : (observation.state === 'ready' && lostService()) ||
            (observation.reason === 'toast-disabled' && backend?.desktopActionReady?.())
          ? UNCHECKED
          : observation,
    preferDesktop: () => now() >= preferAfter,
    ensureAvailable(): Promise<BackendResult> {
      if (backend === null) return Promise.resolve(MISSING)
      if (pendingProbe !== undefined) return pendingProbe
      if (
        lastProbe !== undefined &&
        (lastProbe.result.ok ? !lostService() : now() - lastProbe.atMs < PROBE_RETRY_MS)
      ) {
        return Promise.resolve(lastProbe.result)
      }
      const operation = ++nextOperation
      pendingProbe = probeBackend(backend)
        .then((result) => {
          // The macOS helper can report newer evidence while a probe is in flight.
          if (lastProbe && lastProbe.operation > operation) return lastProbe.result
          lastProbe = { operation, result, atMs: now() }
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
    async show(item: NotificationItem, refresh?: RefreshBody): Promise<BackendResult> {
      if (backend === null) return MISSING
      const operation = ++nextOperation
      try {
        const result = await backend.show(item, refresh)
        if (operation >= observedOperation && backend.kind === 'linux-dbus') {
          if (result.ok) preferAfter = Number.NEGATIVE_INFINITY
          else if (!ITEM_FAILURES.has(result.reason)) preferAfter = now() + PROBE_RETRY_MS
        }
        // macOS uses the same helper for every show. A newer successful show
        // ends a concurrent failure's cooldown as well as restoring readiness.
        if (
          backend.kind === 'macos-osascript' &&
          operation >= observedOperation &&
          (result.ok || BACKEND_FAILURES.has(result.reason))
        )
          lastProbe = { operation, result, atMs: now() }
        if (result.ok) observe(operation, READY)
        else if (BACKEND_FAILURES.has(result.reason)) {
          observe(operation, { state: 'unavailable', reason: result.reason })
        } else if (!ITEM_FAILURES.has(result.reason)) {
          observe(operation, UNCHECKED)
        }
        return result
      } catch (error) {
        if (operation >= observedOperation && backend.kind === 'linux-dbus')
          preferAfter = now() + PROBE_RETRY_MS
        observe(operation, UNCHECKED)
        throw error
      }
    },
  }
}
