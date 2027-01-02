// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Public and internal data shapes of the Windows toast backend.
 *
 * These are plain data contracts: the backend, the registry helpers and the
 * process runner exchange them without depending on the backend class.
 */

import type { NativeProcessRunner } from './process-runner.ts'

export type { ProcessOutcome, ProcessOutcomeKind, ProcessRequest } from './process-runner.ts'
export type Win32ProcessRunner = NativeProcessRunner

/** One value the backend must write for a toast to be shown and clicked. */
export interface RegistryWrite {
  /** Full HKCU key path understood by `reg.exe`. */
  readonly key: string
  /** Value name, or `null` for a key's default value. */
  readonly value: string | null
  /** `REG_SZ` data. Never includes notification text. */
  readonly data: string
}

/** File operations for the loopback port record, injectable for controlled tests. */
export interface Win32PortIo {
  mkdir(path: string): Promise<void>
  writeFile(path: string, text: string): Promise<void>
  unlink(path: string): Promise<void>
}

/** Construction seams; production normally relies on the defaults. */
export interface Win32ToastOptions {
  /** Supplied only by a Windows Desktop host with persistent local storage. */
  readonly desktop?: {
    readonly executable: string
    readonly directory: string
    readonly icon: string
  }
  /** Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform
  /** Defaults to a `spawn`-based runner with a hard timeout. */
  readonly processes?: Win32ProcessRunner
  /** Defaults to the shipped click forwarder; tests inject a fixture path. */
  readonly clickScriptPath?: string
  /** Monotonic time for registration cooldowns. Diagnostics use wall time. */
  readonly now?: () => number
  /**
   * File that records the loopback port this process serves. Production passes
   * `windowsActivationPortFile()`; tests leave it unset so they never touch the
   * real profile.
   */
  readonly portFile?: string
  /** Defaults to node:fs/promises; tests inject controlled I/O. */
  readonly portIo?: Win32PortIo
  /**
   * Origin the host issued the activation URL for. When supplied, the toast
   * backend accepts that origin (HTTP or HTTPS, loopback or LAN); when omitted
   * it keeps the legacy loopback-only check for standalone callers/tests.
   */
  readonly activationOrigin?: () => string
}
