// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import {
  type ClientContext,
  type ConfigFormLike,
  type ConfigFormSnapshotLike,
  type ConfigFormsLike,
  serviceOf,
} from './dsh-ctx.ts'
import { CONFIG_IDS } from './settings-ui-model.ts'
import type { PageFormLike, ReactLike } from './settings-ui-types.ts'

interface FormSnapshot {
  readonly source: ConfigFormLike | null
  readonly state: ConfigFormSnapshotLike
}

export interface SettingsFormOptions {
  readonly ctx: ClientContext
  readonly form: PageFormLike | undefined
  readonly visible: boolean
}

/** Resolve controllers once per provider. A ready legacy namespace can precede the preferred one. */
function watchForms(forms: ConfigFormsLike, publish: (value: FormSnapshot | null) => void) {
  const candidates = new Map<string, ConfigFormLike>()
  const watched = new Set<ConfigFormLike>()
  const disposers: (() => void)[] = []
  let active = true
  let selected: ConfigFormLike | null = null
  const read = (): void => {
    if (!active) return
    let fallback: FormSnapshot | null = null
    for (const id of CONFIG_IDS) {
      try {
        const source = candidates.get(id) ?? forms.get(id)
        if (!source) continue
        candidates.set(id, source)
        if (!watched.has(source)) {
          watched.add(source)
          const off = source.subscribe(read)
          if (typeof off === 'function') disposers.push(off)
        }
        const state = source.getSnapshot()
        // After a controller takes ownership, a refresh must not redirect
        // edits to an older namespace while the new revision is loading.
        if (state.status === 'ready' || (state.status === 'loading' && selected === source)) {
          selected = source
          publish({ source, state })
          return
        }
        if (fallback === null || fallback.state.status === 'unavailable')
          fallback = { source, state }
      } catch {
        // A missing or withdrawn namespace must not disable local preferences.
      }
    }
    selected = null
    publish(fallback)
  }
  read()
  return () => {
    active = false
    for (const off of disposers) {
      try {
        off()
      } catch {
        // A previous provider may already have disposed its subscription.
      }
    }
  }
}

/** Keep the last values on screen while the same form refreshes, without reusing its write access. */
export function useSettingsForm(React: ReactLike, options: SettingsFormOptions) {
  const { ctx, form, visible } = options
  const [service, setService] = React.useState<FormSnapshot | null>(null)
  const lastReady = React.useRef<FormSnapshot | null>(null)
  const useService = visible && form === undefined

  React.useEffect(() => {
    if (!useService) {
      setService(null)
      return
    }
    let active = true
    let stop: (() => void) | undefined
    const refresh = (name: string): void => {
      if (!active || name !== 'configForms') return
      stop?.()
      const forms = serviceOf<ConfigFormsLike>(ctx, name)
      stop = forms ? watchForms(forms, setService) : undefined
      if (!forms) setService(null)
    }
    const off = ctx.on('internal/service', refresh)
    refresh('configForms')
    return () => {
      active = false
      stop?.()
      off()
    }
  }, [ctx, useService])

  const fullForm = useService ? (service?.source ?? null) : null
  const incoming = form?.state ?? (useService ? service?.state : null) ?? null
  React.useEffect(() => {
    if (visible && incoming?.status === 'ready')
      lastReady.current = { source: fullForm, state: incoming }
    else if (!visible || incoming?.status !== 'loading') lastReady.current = null
  }, [incoming, fullForm, visible])
  const snapshot =
    incoming?.status === 'ready'
      ? incoming
      : incoming?.status === 'loading' && lastReady.current?.source === fullForm
        ? lastReady.current.state
        : null
  return { fullForm, incoming, snapshot }
}
