// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Constants shared by the Windows toast backend and its helper modules.
 *
 * Timeouts, limits and registry identity live here so the backend class, the
 * pure formatting helpers and the child-process runner stay free of circular
 * imports.
 */

import { LIMITS } from '../../shared/contract.ts'

/** HKCU key that gives the unpackaged process a display identity. */
export const APP_ID = 'DSH'

/** Separate from ephemeral /click toasts: preserve these across Desktop restarts. */
export const DESKTOP_APP_ID = 'YunAxis.DSH.DesktopNotify'
export const DESKTOP_HISTORY_MS = 72 * 60 * 60 * 1000

/** Name shown above a toast; changing it does not change the history identity. */
export const APP_DISPLAY_NAME = 'DeepSeek Harness'

/** The system toast sound; the OS owns the actual wave file. */
export const DEFAULT_SOUND = 'ms-winsoundevent:Notification.Default'

/**
 * Upper bound for clearing the app's toast history at shutdown.
 *
 * The host allows five seconds for the whole disposal and the helper normally
 * answers in under one.
 */
export const CLEAR_TIMEOUT_MS = 3_000

/** Protocol the toast launch uses; the handler is a fixed PowerShell command. */
export const CLICK_SCHEME = 'dsh-notify'

/**
 * Marks the protocol key as ours. Written with every registration and required
 * before an uninstall deletes the key, so a same-named key owned by another
 * program is reported instead of overwritten or removed.
 */
export const REGISTRY_OWNER = 'yunaxis:dsh-desktop-notify'

/** Longest activation URL accepted into a toast; keeps the registry value and XML bounded. */
export const ACTIVATION_URL_MAX = 8 * 1024
export const TOKEN_QUERY = new RegExp(`^\\?t=[A-Za-z0-9._~-]{1,${String(LIMITS.tokenBytes)}}$`)

/** Every child process gets a timeout; a stuck COM call must not accumulate. */
export const PROCESS_TIMEOUT_MS = 10_000

/**
 * Toast shows are the only unbounded process source: one PowerShell each, any
 * number of callers. Three concurrent helpers keep the peak bounded without
 * serializing a normal burst.
 */
export const TOAST_CONCURRENCY = 3

/** How many shows may wait for a slot; more than this is refused at once. */
export const TOAST_QUEUE_DEPTH = 8

/** A show that could not start within this window is stale and is dropped. */
export const TOAST_QUEUE_WAIT_MS = 5_000

/** A failed registration is not retried on every show; it costs four `reg.exe` runs. */
export const REGISTRATION_RETRY_MS = 30_000

/** Registry reads and writes are local and cheap; still bounded. */
export const REGISTRY_TIMEOUT_MS = 5_000

/** Captured stdout is diagnostic only, so it stays bounded. */
export const OUTPUT_CAP = 8 * 1024

/** File name of the generated toast helper inside its private temp directory. */
export const HELPER_FILE = 'toast.ps1'

/** Temp directory prefix; dispose only deletes a directory carrying it. */
export const HELPER_DIRECTORY_PREFIX = 'dsh-ddn-'

/** Toast tags are identifiers, not user text; the cap is the Windows tag limit. */
export const TAG_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/

/** Flags shared by every PowerShell invocation. */
export const POWERSHELL_FLAGS = [
  '-NoProfile',
  '-NonInteractive',
  '-WindowStyle',
  'Hidden',
  '-ExecutionPolicy',
  'Bypass',
] as const
