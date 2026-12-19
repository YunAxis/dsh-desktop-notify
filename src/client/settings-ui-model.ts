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
    case 'defaultFocusGateEnabled':
      return value.defaultFocusGateEnabled !== false
    case 'debug':
      return value.debug === true
    case 'activeIntegrations':
      return value.activeIntegrations !== false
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
  readonly writable: boolean
  readonly types: readonly KindSetting[]
  readonly browserOn: boolean
  readonly nativeOn: boolean
  readonly defaultFocusGateOn: boolean
  readonly debugOn: boolean
  readonly apiOn: boolean
  readonly activeIntegrationsOn: boolean
}

export interface SettingsViewInput {
  readonly snapshot: ConfigFormSnapshotLike
  readonly incoming: ConfigFormSnapshotLike | null | undefined
  readonly optimistic: Readonly<Record<string, unknown>>
}

/** Host switches reflect only host settings and pending edits, never this browser's permission. */
export function deriveSettingsView(input: SettingsViewInput): SettingsViewState {
  const { snapshot, incoming, optimistic } = input
  const value = snapshot.value ?? {}
  const flag = (key: string): boolean => {
    const next = optimistic[key]
    return typeof next === 'boolean' ? next : hostValueOf(key, value) === true
  }
  return {
    writable: snapshot.writable === true && incoming?.status !== 'unavailable',
    types: (optimistic.types as readonly KindSetting[] | undefined) ?? normalizedTypes(value),
    browserOn: flag('browser'),
    nativeOn: flag('native'),
    defaultFocusGateOn: flag('defaultFocusGateEnabled'),
    debugOn: flag('debug'),
    apiOn: flag('api'),
    activeIntegrationsOn: flag('activeIntegrations'),
  }
}

export type FirefoxCompatibility =
  | 'not-applicable'
  | 'checking'
  | 'manual'
  | 'needs-setup'
  | 'configured'

export function deriveFirefoxCompatibility(
  firefoxOnWindows: boolean,
  snapshot: FirefoxPrefSnapshot | null,
): FirefoxCompatibility {
  if (!firefoxOnWindows) return 'not-applicable'
  if (snapshot === null) return 'checking'
  if (!snapshot.local || !snapshot.available || !snapshot.writable) return 'manual'
  return snapshot.configured ? 'configured' : 'needs-setup'
}
