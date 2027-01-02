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
import { isCustomSound } from './custom-sound.ts'
import type { LocalizedText } from './dsh-ctx.ts'
import type { PagePipelineSnapshot } from './page-pipeline.ts'
import type { PermissionState } from './permission-state.ts'
import {
  PIPELINE_TONE_LABELS,
  type PipelineIndicatorInput,
  pipelineIndicator,
} from './pipeline-indicator.ts'
import { isMacDesktop } from './runtime.ts'
import { Row, SelectMenu, Switch } from './settings-ui-controls.ts'
import {
  ACTIVE_INTEGRATIONS_LABEL,
  desktopNativeHint,
  FIREFOX_MANUAL_HELP,
  KIND_HINTS,
  KIND_LABELS,
  MAC_DESKTOP_HELP,
  PERMISSION_STATUS,
  SETTINGS_COPY,
  SILENCE_OPTIONS,
  SOUND_LABELS,
} from './settings-ui-copy.ts'
import type { FirefoxCompatibility, SettingsViewState } from './settings-ui-model.ts'
import type { ReactLike } from './settings-ui-types.ts'

export interface SettingsRenderInput {
  readonly react: ReactLike
  readonly windowsDesktop?: boolean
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
  readonly soundStatus: 'idle' | 'loading' | 'preview-error' | 'import-error'
  readonly onImport: (file: File) => void
  readonly onSound: (next: BrowserSound) => void
  readonly onPreview: () => void
  readonly onResetFocusGate: () => void
  readonly onSwitch: (field: string, next: boolean) => void
  readonly onKind: (kind: NotificationKind, patch: Partial<Omit<KindSetting, 'kind'>>) => void
  readonly onToggleFirefox: () => void
}

interface SwitchRowOptions {
  readonly react: ReactLike
  readonly hint?: string | undefined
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
  const descriptionId = options.hint ? `ddn-${field}-description` : undefined
  return react.createElement(Row, {
    key: field,
    react,
    label: options.label,
    hint: options.hint,
    descriptionId,
    right: options.right,
    disabled: options.disabled,
    control: react.createElement(Switch, {
      react,
      field,
      descriptionId,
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
  const systemHelp = isMacDesktop() && (permission === 'granted' || permission === 'denied')
  const hint = systemHelp ? MAC_DESKTOP_HELP : status.hint
  return react.createElement(Row, {
    react,
    label: resolveText(SETTINGS_COPY.permission),
    disabled: false,
    right: react.createElement(
      'div',
      { className: 'ddn-status', title: hint },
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
        : systemHelp ||
            permission === 'denied' ||
            permission === 'insecure' ||
            permission === 'home-screen'
          ? renderHelpButton(
              react,
              resolveText(systemHelp ? SETTINGS_COPY.systemHelp : SETTINGS_COPY.permissionHelp),
              hint,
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
        firefox === 'configured' ? '恢复默认并重启' : '试用兼容模式并重启',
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
      { className: 'ddn-status', title: FIREFOX_MANUAL_HELP },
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
    firefoxClickUnverified:
      input.firefox !== 'not-applicable' && !input.pipeline.pageClickConfirmed,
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
  const selected = isCustomSound(sound) ? 'custom' : sound
  const choices: (keyof typeof SOUND_LABELS)[] = [...BROWSER_SOUNDS]
  if (selected === 'custom') choices.push('custom')
  const loading = input.soundStatus === 'loading'
  const importHint = resolveText(SETTINGS_COPY.importHint)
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
      input.soundStatus === 'import-error' ? warning(SETTINGS_COPY.importFailed) : null,
      preset && input.soundStatus === 'preview-error' ? warning(SETTINGS_COPY.previewFailed) : null,
      react.createElement(SelectMenu, {
        react,
        field: 'sound',
        label,
        descriptionId,
        value: selected,
        writable: true,
        busy: null,
        options: choices.map((value) => ({
          value,
          label: resolveText(SOUND_LABELS[value]),
        })),
        retry: input.pageOnly.sound,
        onChange: (next: keyof typeof SOUND_LABELS) =>
          input.onSound(next === 'custom' ? sound : next),
      }),
      preset
        ? react.createElement(
            'button',
            {
              type: 'button',
              title: hint,
              className: 'ddn-btn ddn-btn--sm',
              disabled: loading,
              onClick: input.onPreview,
              'aria-describedby': descriptionId,
              'aria-label': `${resolveText(SETTINGS_COPY.preview)} ${resolveText(SOUND_LABELS[selected])}`,
            },
            resolveText(SETTINGS_COPY.preview),
          )
        : null,
      react.createElement(
        'label',
        { className: 'ddn-btn ddn-btn--sm ddn-import', title: importHint },
        resolveText(
          loading
            ? SETTINGS_COPY.importing
            : selected === 'custom'
              ? SETTINGS_COPY.replaceSound
              : SETTINGS_COPY.chooseSound,
        ),
        react.createElement('input', {
          type: 'file',
          accept: 'audio/*',
          className: 'ddn-sr-only',
          disabled: loading,
          'aria-label': importHint,
          onChange: ({ currentTarget }: { currentTarget: HTMLInputElement }) => {
            const file = currentTarget.files?.[0]
            currentTarget.value = ''
            if (file) input.onImport(file)
          },
        }),
      ),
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
    input.pipeline.host?.access === 'local' ? renderSoundRow(input) : null,
  )
}

function renderHostCard(input: SettingsRenderInput): unknown {
  const { react, host, resolveText } = input
  const hint = desktopNativeHint(
    input.windowsDesktop === true,
    input.pipeline.host,
    host?.nativeOn === true,
  )
  const switches =
    host === null
      ? []
      : (
          [
            ['browser', resolveText(SETTINGS_COPY.hostBrowser), host.browserOn],
            ['native', resolveText(SETTINGS_COPY.hostNative), host.nativeOn],
            [
              'experimentalNativeJump',
              resolveText(SETTINGS_COPY.experimentalNativeJump),
              host.experimentalNativeJump,
            ],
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
            hint: field === 'native' && hint ? resolveText(hint) : undefined,
            writable: host.writable,
            right:
              field === 'experimentalNativeJump'
                ? renderHelpButton(
                    react,
                    resolveText(SETTINGS_COPY.nativeJumpInfo),
                    resolveText(SETTINGS_COPY.nativeJumpHelp),
                  )
                : undefined,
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
