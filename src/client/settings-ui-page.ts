// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The settings page component.
 *
 * The shell registers this component in the `plugins.bundle.config` seat. It
 * owns the hook order and composes the form state, permission watcher, Firefox
 * preference and optimistic writer into the pure view builders.
 */

import type { ClientContext, ConfigFormLike } from './dsh-ctx.ts'
import {
  type PermissionState,
  readPermissionState,
  requestNotificationPermission,
  watchPermission,
} from './permission-prompt.ts'
import { firefoxStatus, useFirefoxPref } from './settings-ui-firefox.ts'
import { useSettingsForm } from './settings-ui-form.ts'
import { deriveSettingsView } from './settings-ui-model.ts'
import type { PageFormLike, ReactLike } from './settings-ui-types.ts'
import { renderSettingsView } from './settings-ui-view.ts'
import { useSettingsWriter } from './settings-ui-writer.ts'

export interface SettingsPageOptions {
  readonly react: ReactLike
  readonly ctx: ClientContext
  readonly forms: { get(id: string): ConfigFormLike | null }
}

/** Build the registered settings component; React is passed through from the shell. */
export function createSettingsPage(
  options: SettingsPageOptions,
): (props: { readonly view?: string; readonly form?: PageFormLike }) => unknown {
  const { react: React, ctx, forms } = options

  function Settings(props: { readonly view?: string; readonly form?: PageFormLike }): unknown {
    const form = useSettingsForm(React, { ctx, form: props.form, forms })
    const [permission, setPermission] = React.useState<PermissionState>(readPermissionState)
    React.useEffect(() => watchPermission(setPermission), [])
    const firefox = useFirefoxPref(React)
    const writer = useSettingsWriter(React, {
      form: props.form,
      fullForm: form.fullForm,
      snapshot: form.snapshot,
    })

    if (props.view === 'summary') {
      return React.createElement('span', { className: 'ddn-hint' }, '桌面通知设置')
    }
    const snapshot = form.snapshot
    if (snapshot === null || snapshot === undefined) {
      return React.createElement(
        'div',
        { className: 'ddn-hint' },
        form.fullForm === null ? '配置服务尚未就绪；稍后重新打开插件页。' : '正在读取配置…',
      )
    }
    if (form.incoming?.status === 'unavailable' && form.lastReady === null) {
      return React.createElement('div', { className: 'ddn-hint' }, '当前配置不可写。')
    }

    const view = deriveSettingsView({
      snapshot,
      incoming: form.incoming,
      optimistic: writer.optimistic,
      permission,
      firefox: firefox.firefox,
    })
    const displayError =
      writer.error ??
      firefox.error ??
      (form.incoming?.status === 'unavailable' ? '当前配置暂不可写，请稍后重试。' : null)

    return renderSettingsView({
      react: React,
      permission,
      writable: view.writable,
      types: view.types,
      browserOn: view.browserOn,
      browserBlocked: view.browserBlocked,
      nativeOn: view.nativeOn,
      debugOn: view.debugOn,
      apiOn: view.apiOn,
      firefoxGate: view.firefoxGate,
      busy: writer.busy,
      error: displayError,
      firefox: firefox.firefox,
      firefoxBusy: firefox.busy,
      firefoxStatus: firefoxStatus(firefox.firefox),
      onRequestPermission: () => {
        void requestNotificationPermission().then(setPermission)
      },
      onSwitch: writer.setSwitch,
      onKind: writer.setKind,
      onToggleFirefox: firefox.toggle,
    })
  }

  return Settings
}
