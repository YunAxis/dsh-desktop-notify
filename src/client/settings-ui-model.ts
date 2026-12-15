// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Pure value mapping and derivation for the plugin settings form.
 *
 * The host form stores booleans with defaults and kinds as a normalized list,
 * so a raw `value[field]` comparison would not match what a control shows.
 * These helpers keep that mapping in one place.
 */

import type { FirefoxPrefSnapshot } from '../shared/contract.ts'
import {
  isSilenceMode,
  type KindSetting,
  type NotificationKind,
  normalizeKindSettings,
} from '../shared/kinds.ts'
import type { ConfigFormLike, ConfigFormSnapshotLike } from './dsh-ctx.ts'
import type { PermissionState } from './permission-prompt.ts'

/** The bundle key used by the Plugin Manager page. */
export const PACKAGE_NAME = '@yunaxis/dsh-desktop-notify'

/** Config namespaces to try, most specific first. */
export const CONFIG_IDS = ['include:desktop-notify', 'desktop-notify', PACKAGE_NAME] as const

export function normalizedTypes(value: Readonly<Record<string, unknown>>): readonly KindSetting[] {
  const fallback = value.silence
  return normalizeKindSettings(value.types, isSilenceMode(fallback) ? fallback : undefined)
}

/**
 * The host value behind one switch or kind list.
 *
 * The form stores booleans with a default and kinds as a normalized list, so a
 * raw `value[field]` comparison would not match what the control shows.
 */
export function hostValueOf(field: string, value: Readonly<Record<string, unknown>>): unknown {
  switch (field) {
    case 'types':
      return normalizedTypes(value)
    case 'browser':
      return value.browser !== false
    case 'native':
      return value.native !== false
    case 'debug':
      return value.debug === true
    case 'api':
      if (typeof value.api === 'boolean') return value.api
      // v2 profiles may still carry only `apiEnabled`; the host treats it as
      // the effective switch until the user writes `api` explicitly.
      return value.apiEnabled !== false
    default:
      return value[field]
  }
}

/** Structural comparison for the small JSON-shaped settings values. */
export function sameSetting(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  try {
    return JSON.stringify(left) === JSON.stringify(right)
  } catch {
    return false
  }
}

/** Drop the named fields from an optimistic override map. */
export function withoutSettings(
  current: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  let changed = false
  const copy = { ...current }
  for (const key of keys) {
    if (!(key in copy)) continue
    delete copy[key]
    changed = true
  }
  return changed ? copy : current
}

/** Stable identity of a form wrapper, when the shell exposes one. */
export function formKey(form: ConfigFormLike): string {
  return form.namespace ?? form.id ?? form.name ?? ''
}

/** Return a new kind list with one row patched; never mutate the snapshot. */
export function applyKindPatch(
  types: readonly KindSetting[],
  kind: NotificationKind,
  patch: Partial<Omit<KindSetting, 'kind'>>,
): readonly KindSetting[] {
  return types.map((row) =>
    row.kind === kind
      ? { ...row, ...patch, ...(kind === 'startup' ? { silence: 'never' as const } : {}) }
      : row,
  )
}

export interface SettingsViewState {
  readonly value: Readonly<Record<string, unknown>>
  readonly writable: boolean
  readonly types: readonly KindSetting[]
  readonly browserOn: boolean
  readonly browserBlocked: boolean
  readonly nativeOn: boolean
  readonly debugOn: boolean
  readonly apiOn: boolean
  readonly firefoxGate: boolean
}

export interface SettingsViewInput {
  readonly snapshot: ConfigFormSnapshotLike
  readonly incoming: ConfigFormSnapshotLike | null | undefined
  readonly optimistic: Readonly<Record<string, unknown>>
  readonly permission: PermissionState
  readonly firefox: FirefoxPrefSnapshot | null
}

/** Combine the host snapshot, optimistic overrides and permission state for rendering. */
export function deriveSettingsView(input: SettingsViewInput): SettingsViewState {
  const value = input.snapshot.value ?? {}
  const writable = input.snapshot.writable === true && input.incoming?.status !== 'unavailable'
  const types =
    (input.optimistic.types as readonly KindSetting[] | undefined) ?? normalizedTypes(value)
  const browserConfiguredOn =
    typeof input.optimistic.browser === 'boolean'
      ? input.optimistic.browser
      : value.browser !== false
  const nativeOn =
    typeof input.optimistic.native === 'boolean' ? input.optimistic.native : value.native !== false
  const debugOn =
    typeof input.optimistic.debug === 'boolean' ? input.optimistic.debug : value.debug === true
  const apiOn =
    typeof input.optimistic.api === 'boolean'
      ? input.optimistic.api
      : (hostValueOf('api', value) as boolean)
  const firefoxGate = input.firefox?.writable === true && input.firefox?.configured === false
  const browserBlocked = input.permission !== 'granted' || firefoxGate
  const browserOn = browserConfiguredOn && !browserBlocked
  return {
    value,
    writable,
    types,
    browserOn,
    browserBlocked,
    nativeOn,
    debugOn,
    apiOn,
    firefoxGate,
  }
}
