// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Element builders for the settings page.
 *
 * Every builder is a plain function over explicit input; the page owns the
 * hooks and state, and this module only composes the elements and classes the
 * stylesheet expects.
 */

import {
  type KindSetting,
  NOTIFICATION_KINDS,
  type NotificationKind,
  type SilenceMode,
} from '../shared/kinds.ts'
import type { LocalizedText } from './dsh-ctx.ts'
import type { PermissionState } from './permission-state.ts'
import { Row, SelectMenu, Switch } from './settings-ui-controls.ts'
import {
  ACTIVE_INTEGRATIONS_HINT,
  ACTIVE_INTEGRATIONS_LABEL,
  browserStatus,
  FIREFOX_MANAGED_HELP,
  FIREFOX_MANUAL_HELP,
  KIND_HINTS,
  KIND_LABELS,
  PERMISSION_STATUS,
} from './settings-ui-copy.ts'
import type { FirefoxCompatibility, SettingsViewState } from './settings-ui-model.ts'
import type { ReactLike } from './settings-ui-types.ts'

export interface SettingsRenderInput {
  readonly react: ReactLike
  readonly permission: PermissionState
  readonly permissionBusy: boolean
  readonly host: SettingsViewState | null
  readonly resolveText: (text: LocalizedText) => string
  readonly hostMessage: string | null
  readonly busy: string | null
  readonly hostError: string | null
  readonly firefoxError: string | null
  readonly firefox: FirefoxCompatibility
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
  readonly hint?: string
  readonly checked: boolean
  readonly writable: boolean
  readonly disabled: boolean
  readonly busy: string | null
  readonly onChange: (next: boolean) => void
}

function renderSwitchRow(options: SwitchRowOptions): unknown {
  const { react, field, hint } = options
  const hintId = hint === undefined ? undefined : `ddn-hint-${field}`
  return react.createElement(Row, {
    key: field,
    react,
    label: options.label,
    hint,
    hintId,
    disabled: options.disabled,
    control: react.createElement(Switch, {
      react,
      field,
      label: options.label,
      descriptionId: hintId,
      checked: options.checked,
      writable: options.writable,
      busy: options.busy,
      onChange: options.onChange,
    }),
  })
}

function renderPermissionRow(input: SettingsRenderInput): unknown {
  const { react, permission } = input
  const status = PERMISSION_STATUS[permission]
  return react.createElement(Row, {
    react,
    label: '此浏览器的通知权限',
    disabled: false,
    hint: status.hint,
    right: react.createElement(
      'div',
      { className: 'ddn-status', title: status.hint },
      permission === 'default'
        ? react.createElement(
            'button',
            {
              type: 'button',
              className: 'ddn-btn ddn-btn--sm',
              disabled: input.permissionBusy,
              onClick: input.onRequestPermission,
            },
            input.permissionBusy ? '等待浏览器授权…' : '申请授权',
          )
        : null,
      react.createElement('span', { className: 'ddn-status__dot', 'data-tone': status.tone }),
      react.createElement('span', { className: 'ddn-status__text' }, status.label),
    ),
  })
}

function renderFirefoxRow(input: SettingsRenderInput): unknown {
  const { react, firefox } = input
  if (firefox === 'not-applicable') return null
  const managed = firefox === 'configured' || firefox === 'needs-setup'
  const action = managed
    ? react.createElement(
        'button',
        {
          type: 'button',
          className: 'ddn-btn ddn-btn--sm',
          disabled: input.firefoxBusy,
          onClick: input.onToggleFirefox,
        },
        firefox === 'configured' ? '撤回并重启' : '设置并重启',
      )
    : null
  return react.createElement(Row, {
    react,
    label: 'Windows Firefox 兼容性',
    disabled: false,
    hint: managed
      ? FIREFOX_MANAGED_HELP
      : firefox === 'manual'
        ? FIREFOX_MANUAL_HELP
        : '正在确认宿主能否管理 Firefox 配置。',
    right: react.createElement(
      'div',
      { className: 'ddn-status' },
      action,
      react.createElement('span', {
        className: 'ddn-status__dot',
        'data-tone': input.firefoxStatus.tone,
      }),
      react.createElement('span', { className: 'ddn-status__text' }, input.firefoxStatus.label),
    ),
  })
}

function renderCardHead(react: ReactLike, title: string, hint?: string): unknown {
  return react.createElement(
    'div',
    { className: 'ddn-card__head' },
    react.createElement('h3', { className: 'ddn-card__title' }, title),
    hint === undefined ? null : react.createElement('p', { className: 'ddn-card__hint' }, hint),
  )
}

function renderBrowserCard(input: SettingsRenderInput): unknown {
  const { react } = input
  const status = browserStatus(input.permission, input.host?.browserOn ?? null, input.firefox)
  return react.createElement(
    'section',
    { className: 'ddn-card' },
    renderCardHead(
      react,
      '当前浏览器',
      '浏览器接收新提醒时须保留 DSH 页面。此处显示权限与兼容性，不检测实际弹窗、跳转或窗口置前。',
    ),
    react.createElement(
      'div',
      { className: 'ddn-status ddn-summary', 'aria-live': 'polite' },
      react.createElement('span', { className: 'ddn-status__dot', 'data-tone': status.tone }),
      react.createElement('span', { className: 'ddn-status__text' }, status.label),
    ),
    renderPermissionRow(input),
    renderFirefoxRow(input),
    renderError(react, input.firefoxError),
  )
}

function renderHostCard(input: SettingsRenderInput): unknown {
  const { react, host, resolveText } = input
  const switches =
    host === null
      ? []
      : (
          [
            ['browser', '宿主浏览器通知', host.browserOn],
            ['native', '宿主原生通知', host.nativeOn],
            ['debug', '调试日志', host.debugOn],
            ['api', '对外 API', host.apiOn],
            [
              'activeIntegrations',
              resolveText(ACTIVE_INTEGRATIONS_LABEL),
              host.activeIntegrationsOn,
              resolveText(ACTIVE_INTEGRATIONS_HINT),
            ],
          ] as const
        ).map(([field, label, checked, hint]) =>
          renderSwitchRow({
            react,
            field,
            label,
            ...(hint === undefined ? {} : { hint }),
            checked,
            writable: host.writable,
            disabled: !host.writable,
            busy: input.busy,
            onChange: (next) => input.onSwitch(field, next),
          }),
        )
  return react.createElement(
    'section',
    { className: 'ddn-card' },
    renderCardHead(
      react,
      '宿主通知配置',
      '开关对整个 DSH 宿主生效，不受当前浏览器授权影响。原生通知显示在宿主设备。',
    ),
    input.hostMessage === null
      ? null
      : react.createElement('p', { className: 'ddn-hint' }, input.hostMessage),
    ...switches,
    renderError(react, input.hostError),
  )
}

function renderKindRow(
  input: SettingsRenderInput,
  host: SettingsViewState,
  kind: NotificationKind,
): unknown {
  const { react, resolveText } = input
  const { writable, types } = host
  const fixedNever = kind === 'startup'
  const kindLabel = KIND_LABELS[kind]
  const kindHint = KIND_HINTS[kind]
  const label = typeof kindLabel === 'string' ? kindLabel : resolveText(kindLabel)
  const hint = typeof kindHint === 'string' ? kindHint : resolveText(kindHint)
  const row = types.find((item) => item.kind === kind)
  return react.createElement(
    'div',
    {
      className: 'ddn-kind',
      key: kind,
      'data-ddn-disabled': writable ? 'false' : 'true',
    },
    react.createElement('span', { className: 'ddn-kind__label', title: hint }, label),
    react.createElement(
      'div',
      { className: 'ddn-kind__controls' },
      react.createElement(Switch, {
        react,
        field: `types.${kind}.enabled`,
        label: `${label}${typeof kindLabel === 'string' ? '通知' : resolveText({ zh: '通知', en: ' notifications' })}`,
        checked: row?.enabled !== false,
        busyKey: `types:${kind}`,
        writable,
        busy: input.busy,
        onChange: (next: boolean) => input.onKind(kind, { enabled: next }),
      }),
      react.createElement(SelectMenu, {
        react,
        field: `types.${kind}.silence`,
        label: `${label}${typeof kindLabel === 'string' ? '的静默档' : resolveText({ zh: '的静默档', en: ' silence mode' })}`,
        value: fixedNever ? 'never' : (row?.silence ?? 'session'),
        busyKey: `types:${kind}`,
        writable: writable && !fixedNever,
        busy: input.busy,
        onChange: (next: SilenceMode) => input.onKind(kind, { silence: next }),
      }),
    ),
  )
}

function renderKindCard(input: SettingsRenderInput): unknown {
  const { react, host } = input
  if (host === null) return null
  return react.createElement(
    'section',
    { className: 'ddn-card' },
    renderCardHead(react, '通知类型与静默（宿主）'),
    react.createElement(
      'div',
      { className: 'ddn-kind-grid' },
      NOTIFICATION_KINDS.map((kind) => renderKindRow(input, host, kind)),
    ),
  )
}

function renderError(react: ReactLike, error: string | null): unknown {
  return error === null
    ? null
    : react.createElement('p', { className: 'ddn-error', role: 'alert' }, error)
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
    renderBrowserCard(input),
    renderHostCard(input),
    renderKindCard(input),
  )
}
