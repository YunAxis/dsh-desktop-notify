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
import { importSound } from './custom-sound.ts'
import { type ClientContext, type LocaleLike, serviceOf } from './dsh-ctx.ts'
import { isFirefoxOnWindows, isWindows } from './firefox-pref.ts'
import type { PagePipelineSource } from './page-pipeline.ts'
import {
  readPermissionState,
  requestNotificationPermission,
  watchPermission,
} from './permission-state.ts'
import { detectRuntime } from './runtime.ts'
import { firefoxStatus, useFirefoxPref } from './settings-ui-firefox.ts'
import { useSettingsForm } from './settings-ui-form.ts'
import { deriveFirefoxCompatibility, deriveSettingsView, hostValueOf } from './settings-ui-model.ts'
import type { PageFormLike, ReactLike, SettingsUiOptions } from './settings-ui-types.ts'
import { renderSettingsView } from './settings-ui-view.ts'
import { useSettingsWriter } from './settings-ui-writer.ts'

export interface SettingsPageOptions extends SettingsUiOptions {
  readonly ctx: ClientContext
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

function useSoundControls(options: SettingsPageOptions, sound: BrowserSound, visible: boolean) {
  const { react, browserPreferences: store, pipeline } = options
  const [status, setStatus] = react.useState<'idle' | 'loading' | 'preview-error' | 'import-error'>(
    'idle',
  )
  const generation = react.useRef(0)
  const local = () =>
    visible && pipeline.get().host?.access === 'local' && store.get().sound === sound
  react.useEffect(() => {
    setStatus('idle')
    return () => {
      generation.current += 1
    }
  }, [sound, visible])
  return {
    soundStatus: status,
    onSound: (next: BrowserSound) => {
      if (!local()) return
      generation.current += 1
      setStatus('idle')
      store.set('sound', next)
    },
    onImport: (file: File) => {
      if (!local()) return
      const current = ++generation.current
      setStatus('loading')
      void importSound(file).then(
        (clip) => {
          if (current !== generation.current || !local()) return
          setStatus('idle')
          store.set('sound', clip)
        },
        () => {
          if (current === generation.current && local()) setStatus('import-error')
        },
      )
    },
    onPreview: () => {
      if (!local()) return
      const current = ++generation.current
      setStatus('idle')
      void options.previewSound(sound).then((ok) => {
        if (current === generation.current && local()) setStatus(ok ? 'idle' : 'preview-error')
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
  const { react: React, ctx, browserPreferences, pipeline } = options

  function Settings(props: { readonly view?: string; readonly form?: PageFormLike }): unknown {
    const visible = props.view !== 'summary'
    const form = useSettingsForm(React, { ctx, form: props.form, visible })
    const locale = useSettingsLocale(React, ctx, visible)
    const permission = useBrowserPermission(React, visible)
    const preferences = useBrowserPreferences(React, browserPreferences, visible)
    const pipelineSnapshot = usePagePipeline(React, pipeline, visible)
    const soundControls = useSoundControls(
      options,
      preferences.value.sound,
      visible && pipelineSnapshot.host?.access === 'local',
    )
    const firefox = useFirefoxPref(React, visible)
    const writer = useSettingsWriter(React, {
      form: props.form,
      fullForm: form.fullForm,
      snapshot: form.snapshot,
      incoming: form.incoming,
      visible,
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
      !form.incoming || form.incoming.status === 'unavailable' || form.snapshot === null
        ? null
        : (form.snapshot.value ?? {})
    const defaultFocusGateEnabled =
      committed === null
        ? (pipelineSnapshot.host?.defaultFocusGateEnabled ?? true)
        : hostValueOf('defaultFocusGateEnabled', committed) === true
    return renderSettingsView({
      windowsDesktop:
        typeof location !== 'undefined' && detectRuntime(location) === 'desktop' && isWindows(),
      react: React,
      permission: permission.state,
      permissionBusy: permission.busy,
      browserPreferences: preferences.value,
      ...soundControls,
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
