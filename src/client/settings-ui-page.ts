// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The settings page component.
 *
 * The shell registers this component in the `plugins.bundle.config` seat. It
 * owns the hook order and composes the host form, browser preferences,
 * permission watcher, and Firefox compatibility state into the view.
 */

import type { BrowserPreferencesStore, BrowserSound } from './browser-preferences.ts'
import { type ClientContext, type ConfigFormLike, type LocaleLike, serviceOf } from './dsh-ctx.ts'
import { isFirefoxOnWindows } from './firefox-pref.ts'
import type { PagePipelineSource } from './page-pipeline.ts'
import {
  readPermissionState,
  requestNotificationPermission,
  watchPermission,
} from './permission-state.ts'
import { firefoxStatus, useFirefoxPref } from './settings-ui-firefox.ts'
import { useSettingsForm } from './settings-ui-form.ts'
import { deriveFirefoxCompatibility, deriveSettingsView, hostValueOf } from './settings-ui-model.ts'
import type { PageFormLike, ReactLike, SettingsUiOptions } from './settings-ui-types.ts'
import { renderSettingsView } from './settings-ui-view.ts'
import { useSettingsWriter } from './settings-ui-writer.ts'

export interface SettingsPageOptions extends SettingsUiOptions {
  readonly ctx: ClientContext
  readonly forms: { get(id: string): ConfigFormLike | null }
}

function useSettingsLocale(React: ReactLike, ctx: ClientContext, visible: boolean) {
  const locale = serviceOf<LocaleLike>(ctx, 'locale')
  const [, refresh] = React.useState(0)
  React.useEffect(() => {
    return visible ? locale?.subscribe?.(() => refresh((n) => n + 1)) : undefined
  }, [locale, visible])
  return locale
}

function useBrowserPermission(React: ReactLike, visible: boolean) {
  const [state, setState] = React.useState(readPermissionState)
  const [busy, setBusy] = React.useState(false)
  const lifetime = React.useRef<{ requesting: boolean } | null>(null)
  React.useEffect(() => {
    if (!visible) return
    lifetime.current = { requesting: false }
    setBusy(false)
    const off = watchPermission(setState)
    return () => {
      lifetime.current = null
      off()
    }
  }, [visible])
  return {
    state,
    busy,
    request: (): void => {
      const active = lifetime.current
      if (active === null || active.requesting) return
      active.requesting = true
      setBusy(true)
      const settle = (): void => {
        if (lifetime.current !== active) return
        active.requesting = false
        setBusy(false)
      }
      void requestNotificationPermission().then(settle, settle)
    },
  }
}

function useBrowserPreferences(React: ReactLike, store: BrowserPreferencesStore, visible: boolean) {
  const read = () => ({ value: store.get(), pageOnly: store.getPageOnly() })
  const [local, setLocal] = React.useState(read)
  React.useEffect(() => {
    if (!visible) return
    const sync = (): void => setLocal(read())
    const off = store.subscribe(sync)
    sync()
    return off
  }, [store, visible])
  return {
    ...local,
    set: store.set,
    resetFocusGate(): void {
      store.resetFocusGate()
    },
  }
}

function useSoundPreview(options: SettingsPageOptions, sound: BrowserSound, visible: boolean) {
  const [failed, setFailed] = options.react.useState(false)
  const generation = options.react.useRef(0)
  options.react.useEffect(() => {
    setFailed(false)
    return () => {
      generation.current += 1
    }
  }, [sound, visible])
  return {
    previewFailed: failed,
    onPreview: () => {
      const current = ++generation.current
      void options.previewSound(sound).then((ok) => {
        if (current === generation.current) setFailed(!ok)
      })
    },
  }
}

function usePagePipeline(React: ReactLike, source: PagePipelineSource, visible: boolean) {
  const [snapshot, setSnapshot] = React.useState(() => source.get())
  React.useEffect(() => {
    if (!visible) return
    const sync = () => setSnapshot(source.get())
    const off = source.subscribe(sync)
    sync()
    return off
  }, [source, visible])
  return snapshot
}

/** Build the registered settings component; React is passed through from the shell. */
export function createSettingsPage(
  options: SettingsPageOptions,
): (props: { readonly view?: string; readonly form?: PageFormLike }) => unknown {
  const { react: React, ctx, forms, browserPreferences, pipeline } = options

  function Settings(props: { readonly view?: string; readonly form?: PageFormLike }): unknown {
    const form = useSettingsForm(React, { ctx, form: props.form, forms })
    const visible = props.view !== 'summary'
    const locale = useSettingsLocale(React, ctx, visible)
    const permission = useBrowserPermission(React, visible)
    const preferences = useBrowserPreferences(React, browserPreferences, visible)
    const preview = useSoundPreview(options, preferences.value.sound, visible)
    const pipelineSnapshot = usePagePipeline(React, pipeline, visible)
    const firefox = useFirefoxPref(React, visible)
    const writer = useSettingsWriter(React, {
      form: props.form,
      fullForm: form.fullForm,
      snapshot: form.snapshot,
    })

    if (props.view === 'summary') {
      return React.createElement('span', null, '桌面通知设置')
    }
    const host =
      form.snapshot === null
        ? null
        : deriveSettingsView({
            snapshot: form.snapshot,
            incoming: form.incoming,
            optimistic: writer.optimistic,
          })
    // An optimistic host switch is not yet the default that delivery uses.
    const committed =
      form.incoming?.status === 'unavailable' || form.snapshot === null
        ? null
        : (form.snapshot.value ?? {})
    const defaultFocusGateEnabled =
      committed === null
        ? (pipelineSnapshot.host?.defaultFocusGateEnabled ?? true)
        : hostValueOf('defaultFocusGateEnabled', committed) === true
    return renderSettingsView({
      react: React,
      permission: permission.state,
      permissionBusy: permission.busy,
      browserPreferences: preferences.value,
      ...preview,
      pageOnly: preferences.pageOnly,
      defaultFocusGateEnabled,
      host,
      hostSwitches:
        committed === null
          ? null
          : {
              browserOn: hostValueOf('browser', committed) === true,
              nativeOn: hostValueOf('native', committed) === true,
            },
      pipeline: pipelineSnapshot,
      resolveText: (text) => locale?.resolveText?.(text) ?? text.zh,
      busy: writer.busy,
      hostError: writer.error?.field === 'types' ? null : (writer.error?.message ?? null),
      kindError: writer.error?.field === 'types' ? writer.error.message : null,
      firefoxError: firefox.error,
      firefox: deriveFirefoxCompatibility(isFirefoxOnWindows(), firefox.firefox),
      firefoxBusy: firefox.busy,
      firefoxStatus: firefoxStatus(firefox.firefox),
      onRequestPermission: permission.request,
      onBrowserPreference: preferences.set,
      onResetFocusGate: preferences.resetFocusGate,
      onSwitch: writer.setSwitch,
      onKind: writer.setKind,
      onToggleFirefox: firefox.toggle,
    })
  }

  return Settings
}
