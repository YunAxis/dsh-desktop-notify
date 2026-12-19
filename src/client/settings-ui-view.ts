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
import type { BrowserPreferences } from './browser-preferences.ts'
import type { LocalizedText } from './dsh-ctx.ts'
import type { PagePipelineSnapshot } from './page-pipeline.ts'
import type { PermissionState } from './permission-state.ts'
import {
  PIPELINE_TONE_LABELS,
  type PipelineIndicatorInput,
  pipelineIndicator,
} from './pipeline-indicator.ts'
import { Row, SelectMenu, Switch } from './settings-ui-controls.ts'
import {
  ACTIVE_INTEGRATIONS_LABEL,
  FIREFOX_MANAGED_HELP,
  FIREFOX_MANUAL_HELP,
  KIND_HINTS,
  KIND_LABELS,
  PERMISSION_STATUS,
  SETTINGS_COPY,
} from './settings-ui-copy.ts'
import type { FirefoxCompatibility, SettingsViewState } from './settings-ui-model.ts'
import type { ReactLike } from './settings-ui-types.ts'

export interface SettingsRenderInput {
  readonly react: ReactLike
  readonly permission: PermissionState
  readonly permissionBusy: boolean
  readonly browserPreferences: BrowserPreferences
  readonly pageOnly: Readonly<Record<keyof BrowserPreferences, boolean>>
  readonly host: SettingsViewState | null
  readonly hostSwitches: PipelineIndicatorInput['switches']
  readonly pipeline: PagePipelineSnapshot
  readonly resolveText: (text: LocalizedText) => string
  readonly hostMessage: string | null
  readonly busy: string | null
  readonly hostError: string | null
  readonly kindError: string | null
  readonly firefoxError: string | null
  readonly firefox: FirefoxCompatibility
  readonly firefoxBusy: boolean
  readonly firefoxStatus: { readonly label: string; readonly tone: 'ok' | 'warn' | 'error' }
  readonly onRequestPermission: () => void
  readonly onBrowserPreference: (field: keyof BrowserPreferences, next: boolean) => void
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
  const { react, permission, resolveText } = input
  const status = PERMISSION_STATUS[permission]
  return react.createElement(Row, {
    react,
    label: resolveText(SETTINGS_COPY.permission),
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
      react.createElement(
        'span',
        { className: 'ddn-status__text', 'aria-live': 'polite' },
        status.label,
      ),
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

function renderIndicator(input: SettingsRenderInput): unknown {
  const { react, resolveText } = input
  const status = pipelineIndicator({
    switches: input.hostSwitches,
    permission: input.permission,
    browserEnabled: input.browserPreferences.browserEnabled,
    page: input.pipeline,
    // The host's default Firefox profile cannot verify this browser's click path.
    firefoxClickUnverified: input.firefox !== 'not-applicable',
  })
  return react.createElement(
    'div',
    { className: 'ddn-summary' },
    react.createElement(
      'div',
      { className: 'ddn-status', role: 'status' },
      react.createElement('span', {
        className: 'ddn-status__dot',
        'aria-hidden': true,
        'data-tone': status.tone,
      }),
      react.createElement(
        'div',
        { className: 'ddn-summary__content' },
        react.createElement(
          'p',
          { className: 'ddn-summary__heading' },
          react.createElement(
            'strong',
            { className: 'ddn-summary__severity' },
            `${resolveText(PIPELINE_TONE_LABELS[status.tone])} · `,
          ),
          react.createElement('span', { className: 'ddn-status__text' }, resolveText(status.label)),
        ),
        status.detail === undefined
          ? null
          : react.createElement('p', { className: 'ddn-hint' }, resolveText(status.detail)),
      ),
    ),
    react.createElement('p', { className: 'ddn-hint' }, resolveText(SETTINGS_COPY.indicatorHint)),
  )
}

function renderBrowserPreference(
  input: SettingsRenderInput,
  field: keyof BrowserPreferences,
  hint?: string,
): unknown {
  return renderSwitchRow({
    react: input.react,
    field,
    label: input.resolveText(SETTINGS_COPY[field]),
    ...(hint === undefined ? {} : { hint }),
    checked: input.browserPreferences[field],
    writable: true,
    disabled: false,
    busy: null,
    onChange: (next) => input.onBrowserPreference(field, next),
  })
}

function renderPageOnlyWarning(
  input: SettingsRenderInput,
  field: keyof BrowserPreferences,
): unknown {
  if (!input.pageOnly[field]) return null
  return input.react.createElement(
    'p',
    { className: 'ddn-warning', role: 'alert' },
    input.resolveText(SETTINGS_COPY.pageOnly),
  )
}

function renderBrowserCard(input: SettingsRenderInput): unknown {
  const { react, resolveText } = input
  return react.createElement(
    'section',
    { className: 'ddn-card' },
    renderCardHead(
      react,
      resolveText(SETTINGS_COPY.browserTitle),
      resolveText(SETTINGS_COPY.browserHint),
    ),
    renderPermissionRow(input),
    renderFirefoxRow(input),
    renderError(react, input.firefoxError),
    renderBrowserPreference(input, 'browserEnabled'),
    renderPageOnlyWarning(input, 'browserEnabled'),
  )
}

function renderHostCard(input: SettingsRenderInput): unknown {
  const { react, host, resolveText } = input
  const switches =
    host === null
      ? []
      : (
          [
            ['browser', resolveText(SETTINGS_COPY.hostBrowser), host.browserOn],
            ['native', resolveText(SETTINGS_COPY.hostNative), host.nativeOn],
            ['debug', resolveText(SETTINGS_COPY.debug), host.debugOn],
            ['api', resolveText(SETTINGS_COPY.api), host.apiOn],
            [
              'activeIntegrations',
              resolveText(ACTIVE_INTEGRATIONS_LABEL),
              host.activeIntegrationsOn,
            ],
          ] as const
        ).map(([field, label, checked]) =>
          renderSwitchRow({
            react,
            field,
            label,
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
      resolveText(SETTINGS_COPY.hostTitle),
      resolveText(SETTINGS_COPY.hostHint),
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
  const { react, host, resolveText } = input
  return react.createElement(
    'section',
    { className: 'ddn-card' },
    renderCardHead(react, resolveText(SETTINGS_COPY.kindTitle)),
    renderBrowserPreference(input, 'focusGateEnabled', resolveText(SETTINGS_COPY.focusGateHint)),
    renderPageOnlyWarning(input, 'focusGateEnabled'),
    react.createElement('p', { className: 'ddn-hint' }, resolveText(SETTINGS_COPY.kindScope)),
    host?.writable !== true
      ? react.createElement('p', { className: 'ddn-hint' }, resolveText(SETTINGS_COPY.kindReadOnly))
      : null,
    renderError(react, input.kindError),
    host === null
      ? null
      : react.createElement(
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
    renderIndicator(input),
    renderHostCard(input),
    renderBrowserCard(input),
    renderKindCard(input),
  )
}
