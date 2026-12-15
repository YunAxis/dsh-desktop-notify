// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Element builders for the settings page.
 *
 * Every builder is a plain function over explicit input; the page owns the
 * hooks and state, and this module only composes the elements and classes the
 * stylesheet expects.
 */

import type { FirefoxPrefSnapshot } from '../shared/contract.ts'
import {
  type KindSetting,
  NOTIFICATION_KINDS,
  type NotificationKind,
  type SilenceMode,
} from '../shared/kinds.ts'
import { isFirefoxOnWindows } from './firefox-pref.ts'
import type { PermissionState } from './permission-prompt.ts'
import { Row, SelectMenu, Switch } from './settings-ui-controls.ts'
import {
  channelLabel,
  channelTone,
  KIND_HINTS,
  KIND_LABELS,
  permissionLabel,
  permissionText,
  permissionTone,
} from './settings-ui-copy.ts'
import type { ReactLike } from './settings-ui-types.ts'

export interface SettingsRenderInput {
  readonly react: ReactLike
  readonly permission: PermissionState
  readonly writable: boolean
  readonly types: readonly KindSetting[]
  readonly browserOn: boolean
  readonly browserBlocked: boolean
  readonly nativeOn: boolean
  readonly debugOn: boolean
  readonly apiOn: boolean
  readonly firefoxGate: boolean
  readonly busy: string | null
  readonly error: string | null
  readonly firefox: FirefoxPrefSnapshot | null
  readonly firefoxBusy: boolean
  readonly firefoxStatus: { readonly label: string; readonly tone: 'ok' | 'warn' | 'error' }
  readonly onRequestPermission: () => void
  readonly onSwitch: (field: string, next: boolean) => void
  readonly onKind: (kind: NotificationKind, patch: Partial<Omit<KindSetting, 'kind'>>) => void
  readonly onToggleFirefox: () => void
}

interface SwitchRowOptions {
  readonly react: ReactLike
  readonly field: string
  readonly label: string
  readonly checked: boolean
  readonly writable: boolean
  readonly disabled: boolean
  readonly busy: string | null
  readonly onChange: (next: boolean) => void
}

function renderSwitchRow(options: SwitchRowOptions): unknown {
  const { react } = options
  return react.createElement(Row, {
    react,
    label: options.label,
    disabled: options.disabled,
    control: react.createElement(Switch, {
      react,
      field: options.field,
      label: options.label,
      checked: options.checked,
      writable: options.writable,
      busy: options.busy,
      onChange: options.onChange,
    }),
  })
}

function renderBrowserRow(input: SettingsRenderInput): unknown {
  return renderSwitchRow({
    react: input.react,
    field: 'browser',
    label: '浏览器通知',
    checked: input.browserOn,
    writable: input.writable && !input.browserBlocked,
    disabled: !input.writable || input.browserBlocked,
    busy: input.busy,
    onChange: (next) => input.onSwitch('browser', next),
  })
}

function renderPermissionRow(input: SettingsRenderInput): unknown {
  const { react, permission } = input
  return react.createElement(Row, {
    react,
    label: '浏览器通知权限',
    disabled: false,
    ...(permission === 'insecure'
      ? {
          hint: '改用 HTTPS 访问，或通过 SSH 隧道、反向代理映射到本机回环地址；修改站点权限不会生效。',
        }
      : {}),
    right: react.createElement(
      'div',
      { className: 'ddn-status', title: permissionText(permission) },
      permission === 'default'
        ? react.createElement(
            'button',
            {
              type: 'button',
              className: 'ddn-btn ddn-btn--sm',
              onClick: input.onRequestPermission,
            },
            '申请',
          )
        : null,
      react.createElement('span', {
        className: 'ddn-status__dot',
        'data-tone': permissionTone(permission),
      }),
      react.createElement('span', { className: 'ddn-status__text' }, permissionLabel(permission)),
    ),
  })
}

function renderFirefoxRow(input: SettingsRenderInput): unknown {
  const { react, firefox } = input
  if (!isFirefoxOnWindows() || firefox === null || firefox.reason === 'not-windows') return null
  const action =
    firefox.available && firefox.writable
      ? react.createElement(
          'button',
          {
            type: 'button',
            className: 'ddn-btn ddn-btn--sm',
            title: '将写入 Firefox user.js，关闭所有 Firefox 窗口并重启；未保存的页面可能丢失。',
            disabled: input.firefoxBusy,
            onClick: input.onToggleFirefox,
          },
          firefox.configured ? '撤回并重启' : '设置并重启',
        )
      : null
  return react.createElement(Row, {
    react,
    label: 'Firefox 兼容性设置',
    disabled: false,
    right: react.createElement(
      'div',
      {
        className: 'ddn-status',
        title: firefox.writable
          ? '写入 Firefox user.js，重启 Firefox 后生效。'
          : '当前请求无法管理 Firefox 配置，详见状态说明。',
      },
      action,
      react.createElement('span', {
        className: 'ddn-status__dot',
        'data-tone': input.firefoxStatus.tone,
      }),
      react.createElement('span', { className: 'ddn-status__text' }, input.firefoxStatus.label),
    ),
  })
}

function renderChannelSwitches(input: SettingsRenderInput): unknown[] {
  const common = {
    react: input.react,
    writable: input.writable,
    disabled: !input.writable,
    busy: input.busy,
  }
  return [
    renderSwitchRow({
      ...common,
      field: 'native',
      label: '原生通知',
      checked: input.nativeOn,
      onChange: (next) => input.onSwitch('native', next),
    }),
    renderSwitchRow({
      ...common,
      field: 'debug',
      label: '调试日志',
      checked: input.debugOn,
      onChange: (next) => input.onSwitch('debug', next),
    }),
    renderSwitchRow({
      ...common,
      field: 'api',
      label: '对外 API',
      checked: input.apiOn,
      onChange: (next) => input.onSwitch('api', next),
    }),
  ]
}

function renderGlobalCard(input: SettingsRenderInput): unknown {
  const { react } = input
  const channel = {
    permission: input.permission,
    firefoxGate: input.firefoxGate,
    browserOn: input.browserOn,
    nativeOn: input.nativeOn,
  }
  return react.createElement(
    'section',
    { className: 'ddn-card' },
    react.createElement(
      'div',
      { className: 'ddn-card__head' },
      react.createElement('h3', { className: 'ddn-card__title' }, '全局通知配置'),
    ),
    react.createElement(
      'div',
      { className: 'ddn-status ddn-summary', 'aria-live': 'polite' },
      react.createElement('span', {
        className: 'ddn-status__dot',
        'data-tone': channelTone(channel),
      }),
      react.createElement('span', { className: 'ddn-status__text' }, channelLabel(channel)),
    ),
    renderBrowserRow(input),
    renderPermissionRow(input),
    renderFirefoxRow(input),
    ...renderChannelSwitches(input),
  )
}

function renderKindRow(input: SettingsRenderInput, kind: NotificationKind): unknown {
  const { react } = input
  const fixedNever = kind === 'startup'
  const row = input.types.find((item) => item.kind === kind)
  return react.createElement(
    'div',
    {
      className: 'ddn-kind',
      key: kind,
      'data-ddn-disabled': input.writable ? 'false' : 'true',
    },
    react.createElement(
      'span',
      { className: 'ddn-kind__label', title: KIND_HINTS[kind] },
      KIND_LABELS[kind],
    ),
    react.createElement(
      'div',
      { className: 'ddn-kind__controls' },
      react.createElement(Switch, {
        react,
        field: `types.${kind}.enabled`,
        label: `${KIND_LABELS[kind]}通知`,
        checked: row?.enabled !== false,
        busyKey: `types:${kind}`,
        writable: input.writable,
        busy: input.busy,
        onChange: (next: boolean) => input.onKind(kind, { enabled: next }),
      }),
      react.createElement(SelectMenu, {
        react,
        field: `types.${kind}.silence`,
        label: `${KIND_LABELS[kind]}的静默档`,
        value: fixedNever ? 'never' : (row?.silence ?? 'session'),
        busyKey: `types:${kind}`,
        writable: input.writable && !fixedNever,
        busy: input.busy,
        onChange: (next: SilenceMode) => input.onKind(kind, { silence: next }),
      }),
    ),
  )
}

function renderKindCard(input: SettingsRenderInput): unknown {
  const { react } = input
  return react.createElement(
    'section',
    { className: 'ddn-card' },
    react.createElement(
      'div',
      { className: 'ddn-card__head' },
      react.createElement('h3', { className: 'ddn-card__title' }, '逐项通知配置'),
    ),
    react.createElement(
      'div',
      { className: 'ddn-kind-grid' },
      NOTIFICATION_KINDS.map((kind) => renderKindRow(input, kind)),
    ),
  )
}

/** Compose the complete settings page tree. */
export function renderSettingsView(input: SettingsRenderInput): unknown {
  const { react } = input
  return react.createElement(
    'div',
    {
      'data-ddn-ui': 'settings',
      'data-ddn-settings': '1',
      className: 'ddn-settings',
    },
    renderGlobalCard(input),
    renderKindCard(input),
    input.error === null
      ? null
      : react.createElement('p', { className: 'ddn-error', role: 'alert' }, input.error),
  )
}
