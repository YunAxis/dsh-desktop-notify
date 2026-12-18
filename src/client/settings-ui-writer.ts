// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Optimistic write state for the settings form.
 *
 * A switch stays optimistic only while the form still reports the value the
 * write started from. When the host snapshot moves, the snapshot is the
 * authority and the override is removed; otherwise a successful write would
 * mask every later change for the rest of the page's life.
 */

import type { KindSetting, NotificationKind } from '../shared/kinds.ts'
import type { ConfigFormLike, ConfigFormSnapshotLike } from './dsh-ctx.ts'
import {
  applyKindPatch,
  hostValueOf,
  normalizedTypes,
  sameSetting,
  withoutSettings,
} from './settings-ui-model.ts'
import type { PageFormLike, ReactLike } from './settings-ui-types.ts'

interface SettingsWriteError {
  readonly field: string
  readonly message: string
}

export interface SettingsWriter {
  readonly busy: string | null
  readonly error: SettingsWriteError | null
  readonly optimistic: Readonly<Record<string, unknown>>
  readonly setSwitch: (field: string, next: boolean) => void
  readonly setKind: (kind: NotificationKind, patch: Partial<Omit<KindSetting, 'kind'>>) => void
}

export interface SettingsWriterOptions {
  readonly form: PageFormLike | undefined
  readonly fullForm: ConfigFormLike | null
  readonly snapshot: ConfigFormSnapshotLike | null
}

interface WriteSettingOptions {
  readonly form: PageFormLike | undefined
  readonly fullForm: ConfigFormLike | null
  readonly field: string
  readonly next: unknown
  readonly busyKey: string
  readonly optimisticKey: string
  readonly baseline: { readonly current: Record<string, unknown> }
  readonly setBusy: (value: string | null | ((current: string | null) => string | null)) => void
  readonly setError: (value: string | null) => void
  readonly setOptimistic: (
    value:
      | Record<string, unknown>
      | ((current: Record<string, unknown>) => Record<string, unknown>),
  ) => void
}

function writeSetting(options: WriteSettingOptions): void {
  options.setBusy(options.busyKey)
  options.setError(null)
  const clear = (): void => {
    options.setBusy((current) => (current === options.busyKey ? null : current))
  }
  const revert = (): void => {
    delete options.baseline.current[options.optimisticKey]
    options.setOptimistic((current) => {
      if (!(options.optimisticKey in current)) return current
      const copy = { ...current }
      delete copy[options.optimisticKey]
      return copy
    })
  }
  const operation =
    options.form === undefined
      ? options.fullForm?.set(options.field, options.next)
      : options.form.mutate(
          [{ op: 'set', path: [options.field], value: options.next }],
          options.form.state.revision,
        )
  if (operation === undefined) {
    clear()
    revert()
    options.setError('配置服务尚未就绪。')
    return
  }
  void operation.then(
    (ok) => {
      clear()
      if (!ok) {
        revert()
        options.setError('保存被宿主拒绝，请重试。')
      }
    },
    () => {
      clear()
      revert()
      options.setError('保存失败，请检查插件状态。')
    },
  )
}

/** Hold the optimistic overrides and expose one switch/kind write path. */
export function useSettingsWriter(
  React: ReactLike,
  options: SettingsWriterOptions,
): SettingsWriter {
  const [busy, setBusy] = React.useState<string | null>(null)
  const [error, setError] = React.useState<SettingsWriteError | null>(null)
  const [optimistic, setOptimistic] = React.useState<Record<string, unknown>>({})
  const baseline = React.useRef<Record<string, unknown>>({})
  const { form, fullForm, snapshot } = options

  React.useEffect(() => {
    if (snapshot === null || snapshot === undefined || snapshot.status !== 'ready') return
    const known = baseline.current
    const keys = Object.keys(known)
    if (keys.length === 0) return
    const host = snapshot.value ?? {}
    const stale = keys.filter(
      (key) => !(key in optimistic) || !sameSetting(hostValueOf(key, host), known[key]),
    )
    if (stale.length === 0) return
    for (const key of stale) delete known[key]
    setOptimistic((current) => withoutSettings(current, stale))
  }, [snapshot, optimistic])

  const value = snapshot?.value ?? {}
  const types = (optimistic.types as readonly KindSetting[] | undefined) ?? normalizedTypes(value)

  const write = (
    field: string,
    next: unknown,
    busyKey: string = field,
    optimisticKey: string = field,
  ): void => {
    writeSetting({
      form,
      fullForm,
      field,
      next,
      busyKey,
      optimisticKey,
      baseline,
      setBusy,
      setError: (message) => setError(message === null ? null : { field, message }),
      setOptimistic,
    })
  }

  const setSwitch = (field: string, next: boolean): void => {
    baseline.current[field] = hostValueOf(field, value)
    setOptimistic((current) => ({ ...current, [field]: next }))
    write(field, next)
  }

  const setKind = (kind: NotificationKind, patch: Partial<Omit<KindSetting, 'kind'>>): void => {
    const next = applyKindPatch(types, kind, patch)
    baseline.current.types = hostValueOf('types', value)
    setOptimistic((current) => ({ ...current, types: next }))
    write('types', next, `types:${kind}`, 'types')
  }

  return { busy, error, optimistic, setSwitch, setKind }
}
