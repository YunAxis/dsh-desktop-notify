// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Config-form discovery and snapshot tracking for the settings page.
 *
 * The page form is preferred when the shell supplies one; otherwise the form
 * service is resolved by namespace, keeping the last ready snapshot while a
 * write transiently reports `loading`.
 */

import type { ClientContext, ConfigFormLike, ConfigFormSnapshotLike } from './dsh-ctx.ts'
import { CONFIG_IDS, formKey } from './settings-ui-model.ts'
import type { PageFormLike, ReactLike } from './settings-ui-types.ts'

export interface SettingsFormState {
  readonly fullForm: ConfigFormLike | null
  readonly incoming: ConfigFormSnapshotLike | null
  readonly snapshot: ConfigFormSnapshotLike | null
  readonly lastReady: ConfigFormSnapshotLike | null
}

export interface SettingsFormOptions {
  readonly ctx: ClientContext
  readonly form: PageFormLike | undefined
  readonly forms: { get(id: string): ConfigFormLike | null }
}

export function resolveConfigForm(forms: {
  get(id: string): ConfigFormLike | null
}): ConfigFormLike | null {
  let fallback: ConfigFormLike | null = null
  for (const id of CONFIG_IDS) {
    try {
      const candidate = forms.get(id)
      if (candidate === null) continue
      fallback ??= candidate
      if (candidate.getSnapshot().status !== 'unavailable') return candidate
    } catch {}
  }
  return fallback
}

/** Track the active config form and its latest ready snapshot. */
export function useSettingsForm(React: ReactLike, options: SettingsFormOptions): SettingsFormState {
  const { ctx, form, forms } = options
  const [fullSnapshot, setFullSnapshot] = React.useState<ConfigFormSnapshotLike | null>(null)
  const [lastReady, setLastReady] = React.useState<ConfigFormSnapshotLike | null>(null)
  const [, bumpForm] = React.useState(0)
  const formRef = React.useRef<ConfigFormLike | null>(null)

  if (form === undefined) {
    const candidate = resolveConfigForm(forms)
    const cached = formRef.current
    if (candidate !== null) {
      if (cached === null) {
        formRef.current = candidate
      } else {
        const same = formKey(cached) === formKey(candidate)
        if (!same || cached.getSnapshot().status === 'unavailable') formRef.current = candidate
      }
    }
  }
  const fullForm = form === undefined ? formRef.current : null

  React.useEffect(() => {
    if (form !== undefined) return undefined
    return ctx.on('internal/service', (name) => {
      if (name === 'configForms') bumpForm((value) => value + 1)
    })
  }, [])

  React.useEffect(() => {
    if (fullForm === null) return undefined
    const read = (): void => {
      try {
        const next = fullForm.getSnapshot()
        // A write may transiently report `loading`; replacing the whole form
        // with a spinner makes every control flicker and go unusable.
        if (next.status === 'loading') return
        setFullSnapshot(next)
        if (next.status === 'ready') setLastReady(next)
      } catch {
        setFullSnapshot(null)
      }
    }
    read()
    const off = fullForm.subscribe(read)
    return typeof off === 'function' ? off : undefined
  }, [fullForm])

  React.useEffect(() => {
    const next = form?.state
    if (next?.status === 'ready') setLastReady(next)
  }, [form?.state])

  const incoming = form?.state ?? fullSnapshot
  const snapshot =
    incoming?.status === 'ready'
      ? incoming
      : fullSnapshot?.status === 'ready'
        ? fullSnapshot
        : lastReady
  return { fullForm, incoming, snapshot, lastReady }
}
