// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The settings page component.
 *
 * The shell registers this component in the `plugins.bundle.config` seat. It
 * owns the hook order and composes the form state, permission watcher, Firefox
 * preference and optimistic writer into the pure view builders.
 */

import { type ClientContext, type ConfigFormLike, type LocaleLike, serviceOf } from './dsh-ctx.ts'
import { isFirefoxOnWindows } from './firefox-pref.ts'
import {
  readPermissionState,
  requestNotificationPermission,
  watchPermission,
} from './permission-state.ts'
import { firefoxStatus, useFirefoxPref } from './settings-ui-firefox.ts'
import { useSettingsForm } from './settings-ui-form.ts'
import { deriveFirefoxCompatibility, deriveSettingsView } from './settings-ui-model.ts'
import type { PageFormLike, ReactLike } from './settings-ui-types.ts'
import { renderSettingsView } from './settings-ui-view.ts'
import { useSettingsWriter } from './settings-ui-writer.ts'

export interface SettingsPageOptions {
  readonly react: ReactLike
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

/** Build the registered settings component; React is passed through from the shell. */
export function createSettingsPage(
  options: SettingsPageOptions,
): (props: { readonly view?: string; readonly form?: PageFormLike }) => unknown {
  const { react: React, ctx, forms } = options

  function Settings(props: { readonly view?: string; readonly form?: PageFormLike }): unknown {
    const form = useSettingsForm(React, { ctx, form: props.form, forms })
    const visible = props.view !== 'summary'
    const locale = useSettingsLocale(React, ctx, visible)
    const permission = useBrowserPermission(React, visible)
    const firefox = useFirefoxPref(React, visible)
    const writer = useSettingsWriter(React, {
      form: props.form,
      fullForm: form.fullForm,
      snapshot: form.snapshot,
    })

    if (props.view === 'summary') {
      return React.createElement('span', { className: 'ddn-hint' }, '桌面通知设置')
    }
    const host =
      form.snapshot === null
        ? null
        : deriveSettingsView({
            snapshot: form.snapshot,
            incoming: form.incoming,
            optimistic: writer.optimistic,
          })
    const hostMessage =
      form.incoming?.status === 'unavailable'
        ? '宿主配置暂不可写。'
        : host === null
          ? '尚未读到宿主配置；稍后重新打开插件页。'
          : host.writable
            ? null
            : '当前宿主配置只读。'

    return renderSettingsView({
      react: React,
      permission: permission.state,
      permissionBusy: permission.busy,
      host,
      resolveText: (text) => locale?.resolveText?.(text) ?? text.zh,
      hostMessage,
      busy: writer.busy,
      hostError: writer.error,
      firefoxError: firefox.error,
      firefox: deriveFirefoxCompatibility(isFirefoxOnWindows(), firefox.firefox),
      firefoxBusy: firefox.busy,
      firefoxStatus: firefoxStatus(firefox.firefox),
      onRequestPermission: permission.request,
      onSwitch: writer.setSwitch,
      onKind: writer.setKind,
      onToggleFirefox: firefox.toggle,
    })
  }

  return Settings
}
