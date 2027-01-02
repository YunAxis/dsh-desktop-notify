// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The native notification port.
 *
 * Platform backends translate one bounded item into the OS notification
 * service and report an activation through the callback they install. The
 * port is deliberately smaller than any platform API: no retries, no
 * scheduling, and no fallback between backends — the composition root selects
 * one backend and the notifier calls it at most once per intent.
 */

import type { NativeBackendKind } from '../../shared/contract.ts'
import type { TargetKind } from '../../shared/target.ts'
import type { NativeJump } from '../native-jump.ts'

/** Everything a native backend may render or carry into an activation. */
export interface NotificationItem {
  /** In-process capability only. Never serialize this or pass it to the OS. */
  readonly nativeJump?: NativeJump
  readonly deliveryId: string
  readonly title: string
  readonly body: string
  /** Replaces the previous notification with the same tag on platforms that support it. */
  readonly tag: string
  /**
   * Already-issued activation URL for this delivery, or `null` when the
   * notification has no click target. Backends treat it as an opaque string:
   * it may contain a capability token and must never be logged.
   */
  readonly activationUrl: string | null
  /** Windows desktop only: a digest, never a URL, token or session id. */
  readonly desktopTicket?: string
  /** Absolute PNG path used as the notification logo, or `null` when absent. */
  readonly iconPath: string | null
  readonly targetKind: TargetKind
  readonly createdAtMs: number
}

/** State of the click path, when a backend has one beyond showing the toast. */
export type ClickStatus = 'ready' | 'pending' | 'failed' | 'unsupported'

/** Whether the desktop's own `dsh://` entrance is registered. */
export type LaunchStatus = 'available' | 'unavailable' | 'unknown'

/** Where the display identity came from. */
export interface NativeIdentity {
  readonly aumid: string | null
  readonly source: 'registry' | 'shortcut' | null
}

/** Structured native facts for `/status`; every field is optional to observe. */
export interface NativeDiagnostics {
  readonly identity: NativeIdentity | null
  /** The platform notification setting, when the backend read one. */
  readonly setting: string | null
  /** Whether a toast click can reach the desktop app's `dsh://` entrance. */
  readonly launch: LaunchStatus
  /** The last failed stage and its fixed code, when one is known. */
  readonly lastError: {
    readonly stage: 'registration' | 'activation' | 'show' | 'history'
    readonly code: string
    readonly atMs: number
  } | null
}

/** A backend failure with a reason safe to log. */
export interface BackendFailure {
  readonly ok: false
  readonly reason: string
}

/** A backend success. */
export interface BackendSuccess {
  readonly ok: true
  /** This specific toast carried the issued Desktop button in its XML. */
  readonly actionAttached?: true
}

/** Result of showing one notification. */
export type BackendResult = BackendSuccess | BackendFailure

/** The host can withdraw a pending item or refresh its text until OS handoff. */
export type RefreshBody = () => string | null
export const WITHDRAWN = { ok: false, reason: 'delivery-withdrawn' } as const

/** Call synchronously after the last await and before sending any display text. */
export function currentBody(item: NotificationItem, refresh?: RefreshBody): string | null {
  if (!refresh) return item.body
  try {
    return refresh()
  } catch {
    return null
  }
}

/**
 * One platform notification service.
 *
 * A delivery requests `probe()` on demand. Self-checks and status reports
 * read existing observations instead of touching the OS. A `show()` rejection
 * is treated as a dropped native delivery.
 */
export interface NotificationBackend {
  readonly kind: NativeBackendKind
  /**
   * Whether a click can still reach the host. Registration is best-effort and
   * never gates display: a missing handler costs the click, not the toast.
   */
  clickStatus?(): ClickStatus
  /** Whether the desktop `dsh://open` entrance is registered, when known. */
  launchStatus?(): LaunchStatus
  /** Register and probe the independent, durable Windows desktop identity. */
  prepareDesktop?(): Promise<boolean>
  /** Independent of click registration. Never initiates a probe. */
  desktopAlertsDisabled?(): boolean
  desktopActionReady?(): boolean
  /** Explicit removal, never called during normal shutdown. */
  unregisterDesktop?(): Promise<boolean>
  /** Structured facts for `/status`, when the backend can report them. */
  describe?(): NativeDiagnostics
  /** Explicitly remove this plugin's click registration, when the backend has one. */
  unregister?(): Promise<boolean>
  /** Why the last availability probe failed, when the backend knows. */
  unavailable?(): string | null
  probe(): Promise<boolean>
  show(item: NotificationItem, refresh?: RefreshBody): Promise<BackendResult>
  /**
   * Remove this app's notifications from the OS history, when the platform
   * exposes one. Absent means the platform has no such control.
   */
  clearHistory?(): Promise<boolean>
  dispose(): Promise<void>
}
