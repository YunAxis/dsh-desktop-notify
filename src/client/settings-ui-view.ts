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
  isFixedNeverSilence,
  type KindSetting,
  type NotificationKind,
  type SilenceMode,
} from '../shared/kinds.ts'
import {
  BROWSER_SOUNDS,
  type BrowserPreferences,
  type BrowserPreferencesStore,
  type BrowserSound,
  type BrowserSwitch,
  type PageOnlyPreferences,
} from './browser-preferences.ts'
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
  FIREFOX_MANUAL_HELP,
  KIND_HINTS,
  KIND_LABELS,
  PERMISSION_STATUS,
  SETTINGS_COPY,
  SILENCE_OPTIONS,
  SOUND_LABELS,
} from './settings-ui-copy.ts'
import type { FirefoxCompatibility, SettingsViewState } from './settings-ui-model.ts'
import type { ReactLike } from './settings-ui-types.ts'

export interface SettingsRenderInput {
  readonly react: ReactLike
  readonly permission: PermissionState
  readonly permissionBusy: boolean
  readonly browserPreferences: BrowserPreferences
  readonly pageOnly: PageOnlyPreferences
  readonly defaultFocusGateEnabled: boolean
  readonly host: SettingsViewState | null
  readonly hostSwitches: PipelineIndicatorInput['switches']
  readonly pipeline: PagePipelineSnapshot
  readonly resolveText: (text: LocalizedText) => string
  readonly busy: string | null
  readonly hostError: string | null
  readonly kindError: string | null
  readonly firefoxError: string | null
  readonly firefox: FirefoxCompatibility
  readonly firefoxBusy: boolean
  readonly firefoxStatus: { readonly label: string; readonly tone: 'ok' | 'warn' | 'error' }
  readonly onRequestPermission: () => void
  readonly onBrowserPreference: BrowserPreferencesStore['set']
  readonly previewFailed: boolean
  readonly onPreview: () => void
  readonly onResetFocusGate: () => void
  readonly onSwitch: (field: string, next: boolean) => void
  readonly onKind: (kind: NotificationKind, patch: Partial<Omit<KindSetting, 'kind'>>) => void
  readonly onToggleFirefox: () => void
}

interface SwitchRowOptions {
  readonly react: ReactLike
  readonly field: string
  readonly label: string
  readonly right?: unknown
  readonly checked: boolean
  readonly writable: boolean
  readonly disabled: boolean
  readonly busy: string | null
  readonly onChange: (next: boolean) => void
}

function renderSwitchRow(options: SwitchRowOptions): unknown {
  const { react, field } = options
  return react.createElement(Row, {
    key: field,
    react,
    label: options.label,
    right: options.right,
    disabled: options.disabled,
    control: react.createElement(Switch, {
      react,
      field,
      label: options.label,
      checked: options.checked,
      writable: options.writable,
      busy: options.busy,
      onChange: options.onChange,
    }),
  })
}

function renderHelpButton(react: ReactLike, label: string, message: string): unknown {
  return react.createElement(
    'button',
    { type: 'button', className: 'ddn-btn ddn-btn--sm', onClick: () => window.alert(message) },
    label,
  )
}

function renderPermissionRow(input: SettingsRenderInput): unknown {
  const { react, permission, resolveText } = input
  const status = PERMISSION_STATUS[permission]
  return react.createElement(Row, {
    react,
    label: resolveText(SETTINGS_COPY.permission),
    disabled: false,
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
        : permission === 'denied' || permission === 'insecure'
          ? renderHelpButton(react, resolveText(SETTINGS_COPY.permissionHelp), status.hint)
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
  const { react, firefox, resolveText } = input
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
    : firefox === 'manual'
      ? renderHelpButton(react, resolveText(SETTINGS_COPY.firefoxHelp), FIREFOX_MANUAL_HELP)
      : null
  return react.createElement(Row, {
    react,
    label: 'Windows Firefox 兼容性',
    disabled: false,
    right: react.createElement(
      'div',
      { className: 'ddn-status', title: firefox === 'manual' ? FIREFOX_MANUAL_HELP : undefined },
      action,
      react.createElement('span', {
        className: 'ddn-status__dot',
        'data-tone': input.firefoxStatus.tone,
      }),
      react.createElement('span', { className: 'ddn-status__text' }, input.firefoxStatus.label),
    ),
  })
}

function renderCardHead(react: ReactLike, title: string): unknown {
  return react.createElement('h3', { className: 'ddn-card__title' }, title)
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
    { className: 'ddn-status ddn-summary', role: 'status' },
    react.createElement('span', {
      className: 'ddn-status__dot',
      'aria-hidden': true,
      'data-tone': status.tone,
    }),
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
  )
}

function renderRestoreDefault(input: SettingsRenderInput): unknown {
  const { react, resolveText } = input
  const canRestore =
    input.browserPreferences.focusGateEnabled !== undefined || input.pageOnly.focusGateEnabled
  return react.createElement(
    'button',
    {
      type: 'button',
      className: 'ddn-btn ddn-btn--sm ddn-follow-host',
      'aria-disabled': canRestore ? undefined : true,
      tabIndex: canRestore ? undefined : -1,
      onClick: () => {
        if (canRestore) input.onResetFocusGate()
      },
    },
    resolveText(canRestore ? SETTINGS_COPY.restoreHostDefault : SETTINGS_COPY.followHost),
  )
}

function renderBrowserPreference(input: SettingsRenderInput, field: BrowserSwitch): unknown {
  const { react, resolveText } = input
  const unsaved = input.pageOnly[field]
  const focusGate = field === 'focusGateEnabled'
  return renderSwitchRow({
    react,
    field,
    label: resolveText(SETTINGS_COPY[field]),
    checked: input.browserPreferences[field] ?? input.defaultFocusGateEnabled,
    writable: true,
    disabled: false,
    busy: null,
    right:
      focusGate || unsaved
        ? react.createElement(
            'div',
            { className: 'ddn-pref-actions' },
            unsaved
              ? react.createElement(
                  'span',
                  { className: 'ddn-warning', role: 'alert' },
                  resolveText(SETTINGS_COPY.pageOnly),
                )
              : null,
            focusGate ? renderRestoreDefault(input) : null,
          )
        : null,
    onChange: (next) => input.onBrowserPreference(field, next),
  })
}

function renderSoundRow(input: SettingsRenderInput): unknown {
  const {
    react,
    resolveText,
    browserPreferences: { sound },
  } = input
  const label = resolveText(SETTINGS_COPY.sound)
  const hint = resolveText(SETTINGS_COPY.soundHint)
  const descriptionId = 'ddn-sound-description'
  const preset = sound !== 'silent' && sound !== 'system'
  const warning = (message: LocalizedText) =>
    react.createElement('span', { className: 'ddn-warning', role: 'alert' }, resolveText(message))
  return react.createElement(Row, {
    react,
    label,
    disabled: false,
    control: react.createElement(
      'div',
      { className: 'ddn-pref-actions' },
      react.createElement('span', { className: 'ddn-sr-only', id: descriptionId }, hint),
      input.pageOnly.sound ? warning(SETTINGS_COPY.pageOnly) : null,
      preset && input.previewFailed ? warning(SETTINGS_COPY.previewFailed) : null,
      react.createElement(SelectMenu, {
        react,
        field: 'sound',
        label,
        descriptionId,
        value: sound,
        writable: true,
        busy: null,
        options: BROWSER_SOUNDS.map((value) => ({
          value,
          label: resolveText(SOUND_LABELS[value]),
        })),
        retry: input.pageOnly.sound,
        onChange: (next: BrowserSound) => input.onBrowserPreference('sound', next),
      }),
      preset
        ? react.createElement(
            'button',
            {
              type: 'button',
              title: hint,
              className: 'ddn-btn ddn-btn--sm',
              onClick: input.onPreview,
              'aria-describedby': descriptionId,
              'aria-label': `${resolveText(SETTINGS_COPY.preview)} ${resolveText(SOUND_LABELS[sound])}`,
            },
            resolveText(SETTINGS_COPY.preview),
          )
        : null,
    ),
  })
}

function renderBrowserCard(input: SettingsRenderInput): unknown {
  const { react, resolveText } = input
  return react.createElement(
    'section',
    { className: 'ddn-card' },
    renderCardHead(react, resolveText(SETTINGS_COPY.browserTitle)),
    renderPermissionRow(input),
    renderFirefoxRow(input),
    renderError(react, input.firefoxError),
    renderBrowserPreference(input, 'browserEnabled'),
    renderBrowserPreference(input, 'focusGateEnabled'),
    renderSoundRow(input),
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
            [
              'defaultFocusGateEnabled',
              resolveText(SETTINGS_COPY.defaultFocusGateEnabled),
              host.defaultFocusGateOn,
            ],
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
    renderCardHead(react, resolveText(SETTINGS_COPY.hostTitle)),
    ...switches,
    renderError(react, input.hostError),
  )
}

function renderKindRow(input: SettingsRenderInput, writable: boolean, row: KindSetting): unknown {
  const { react, resolveText } = input
  const { kind, enabled, silence } = row
  const kindLabel = KIND_LABELS[kind]
  const kindHint = KIND_HINTS[kind]
  const label = typeof kindLabel === 'string' ? kindLabel : resolveText(kindLabel)
  const hint = typeof kindHint === 'string' ? kindHint : resolveText(kindHint)
  const descriptionId = `ddn-kind-${kind}-description`
  return react.createElement(
    'div',
    {
      className: 'ddn-kind',
      key: kind,
      'data-ddn-disabled': writable ? 'false' : 'true',
    },
    react.createElement('span', { className: 'ddn-kind__label', title: hint }, label),
    react.createElement('span', { className: 'ddn-sr-only', id: descriptionId }, hint),
    react.createElement(
      'div',
      { className: 'ddn-kind__controls' },
      react.createElement(Switch, {
        react,
        field: `types.${kind}.enabled`,
        descriptionId,
        label: `${label}${typeof kindLabel === 'string' ? '通知' : resolveText({ zh: '通知', en: ' notifications' })}`,
        checked: enabled,
        busyKey: `types:${kind}`,
        writable,
        busy: input.busy,
        onChange: (next: boolean) => input.onKind(kind, { enabled: next }),
      }),
      react.createElement(SelectMenu, {
        react,
        field: `types.${kind}.silence`,
        descriptionId,
        label: `${label}${typeof kindLabel === 'string' ? '的静默档' : resolveText({ zh: '的静默档', en: ' silence mode' })}`,
        value: silence,
        options: SILENCE_OPTIONS,
        busyKey: `types:${kind}`,
        writable: writable && !isFixedNeverSilence(kind),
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
    renderError(react, input.kindError),
    host === null
      ? null
      : react.createElement(
          'div',
          { className: 'ddn-kind-grid' },
          host.types.map((row) => renderKindRow(input, host.writable, row)),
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
