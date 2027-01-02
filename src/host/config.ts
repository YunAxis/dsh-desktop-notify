// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Plugin configuration.
 *
 * The schema is strict: a typo in the patch file must fail the load with the
 * offending key, not silently fall back to a default that hides the mistake.
 */

import Schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import {
  isSilenceMode,
  type KindSetting,
  kindSettingOf,
  type NotificationKind,
  normalizeKindSetting,
  normalizeKindSettings,
  SILENCE_MODES,
  type SilenceMode,
} from '../shared/kinds.ts'

export { SILENCE_MODES, type SilenceMode } from '../shared/kinds.ts'

const DEFAULT_FOCUS_GATE_ENABLED = true

/**
 * Settings-page schema exposed to the DSH Loader.
 *
 * The fields are volatile: the settings service writes them without remounting
 * the plugin, and `parseConfig` returns getters so the running notifier reads
 * the accepted value on every delivery. The page therefore shows live switches
 * rather than a snapshot that only applies after a restart.
 */
export const Config = Schema.object({
  // The plugin page's own switch is the master control. `enabled` stays
  // accepted for old profiles but is hidden and no longer gates delivery.
  enabled: Schema.boolean().default(true).hidden(),
  browser: Schema.boolean()
    .default(true)
    .description('允许合格页面接收浏览器通知；关闭时仍遵守原生通道的本地边界。')
    .volatile(),
  native: Schema.boolean()
    .default(true)
    .description(
      '允许本机使用 Windows Toast、Linux D-Bus 或 macOS 桌面端通知。远程访问仅使用浏览器通知。',
    )
    .volatile(),
  experimentalNativeJump: Schema.boolean()
    .default(false)
    .description(
      'Windows 本机网页的原生通知可通过 UI Automation 选中已有的 Firefox 或 Chrome 标签，标题会短暂显示随机标记。',
    )
    .volatile(),
  // Deliberately no schema default: parseConfig must still be able to tell
  // "the user did not set this" from "the loader filled in a default".
  silence: Schema.union(SILENCE_MODES)
    .description('逐项设置缺少时使用的默认静默档；未设置时使用各事件自身的默认档。')
    .volatile(),
  defaultFocusGateEnabled: Schema.boolean()
    .default(DEFAULT_FOCUS_GATE_ENABLED)
    .description('浏览器未单独设置时使用的聚焦门控默认值。')
    .volatile(),
  debug: Schema.boolean()
    .default(false)
    .description('写入额外诊断日志；不会记录令牌或通知正文。')
    .volatile(),
  api: Schema.boolean().description('允许其它插件通过 desktopNotify 服务推送通知。').volatile(),
  activeIntegrations: Schema.boolean()
    .default(true)
    .description('控制桌面通知主动接入其他插件的可选联动；与对外 API 独立。')
    .volatile(),
  // v2 row kept hidden so an existing profile patch still passes the schema.
  apiEnabled: Schema.boolean().hidden(),
  ledPort: Schema.string().default('auto').hidden(),
  ledBaud: Schema.number().default(115200).hidden(),
  ledAttention: Schema.boolean().default(true).hidden(),
  // No row/table defaults here either: an omitted `types` row must keep its
  // user-intended absence so parseConfig can apply either the top-level
  // silence fallback or the kind's own default.
  types: Schema.array(
    Schema.object({
      kind: Schema.string().required(),
      enabled: Schema.boolean(),
      silence: Schema.union(SILENCE_MODES),
    }),
  )
    .description('逐项通知开关与静默档；关闭后该类事件不投递。')
    .volatile(),
})

/** User-visible plugin configuration. */
export interface PluginConfig {
  /** Whether an attached page may receive a browser notification. */
  readonly browser: boolean
  /** Fallback silence policy for a kind with no explicit row. */
  readonly silence: SilenceMode
  /** Whether browsers without an override can silence notifications by focus. */
  readonly defaultFocusGateEnabled: boolean
  /** Whether native delivery is enabled within the host-local boundary. */
  readonly native: boolean
  readonly experimentalNativeJump?: boolean
  /** Extra diagnostic logging; never enables token logging. */
  readonly debug: boolean
  /** Whether other plugins may push through the `desktopNotify` service. */
  readonly api: boolean
  /** Whether desktop notifications may initiate optional cross-plugin integrations. */
  readonly activeIntegrations: boolean
  /** One complete, ordered row per known kind, read live from the settings. */
  readonly kindSettings: readonly KindSetting[]
  readKind?(kind: NotificationKind): KindSetting
}

export function readKindSetting(config: PluginConfig, kind: NotificationKind): KindSetting {
  return config.readKind?.(kind) ?? kindSettingOf(config.kindSettings, kind, config.silence)
}

const KindSettingSchema = z
  .object({
    kind: z.string(),
    enabled: z.boolean().default(true),
    silence: z.enum(SILENCE_MODES).default('session'),
  })
  .strict()

const ConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    browser: z.boolean().default(true),
    silence: z.enum(SILENCE_MODES).default('session'),
    defaultFocusGateEnabled: z.boolean().default(DEFAULT_FOCUS_GATE_ENABLED),
    native: z.boolean().default(true),
    experimentalNativeJump: z.boolean().default(false),
    debug: z.boolean().default(false),
    api: z.boolean().default(true),
    activeIntegrations: z.boolean().default(true),
    apiEnabled: z.boolean().optional(),
    ledPort: z.string().optional(),
    ledBaud: z.number().optional(),
    ledAttention: z.boolean().optional(),
    // v2 keys remain accepted so an existing profile patch does not block a
    // load. Rows whose kind no longer exists are dropped by normalization.
    types: z.array(KindSettingSchema).optional(),
    ledEnabled: z.boolean().optional(),
    ledBuzzer: z.boolean().optional(),
    ledBrightness: z.number().optional(),
  })
  .strict()

/**
 * Normalize the Cordis config object.
 *
 * Volatile fields arrive as `{ get() }` wrappers so a settings write can be
 * observed without remounting the plugin. The returned object keeps getters
 * for those fields; callers therefore always read the current accepted value.
 * `undefined` and `null` both mean "no user overrides"; any other malformed
 * value throws with a message naming the key.
 */
export function parseConfig(raw: unknown): PluginConfig {
  const source =
    raw === undefined || raw === null || typeof raw !== 'object'
      ? {}
      : (raw as Record<string, unknown>)
  const initial = {
    ...source,
    enabled: unwrap(source.enabled),
    browser: unwrap(source.browser),
    silence: unwrap(source.silence),
    defaultFocusGateEnabled: unwrap(source.defaultFocusGateEnabled),
    native: unwrap(source.native),
    experimentalNativeJump: unwrap(source.experimentalNativeJump),
    debug: unwrap(source.debug),
    api: unwrap(source.api),
    activeIntegrations: unwrap(source.activeIntegrations),
    types: unwrap(source.types),
  }
  const parsed = ConfigSchema.safeParse(initial)
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ')
    throw new Error(`dsh-desktop-notify: invalid config: ${detail}`)
  }
  const readOptional = (field: string): unknown => {
    const current = source[field]
    return isVolatile(current) ? current.get() : current
  }
  const read = <T>(field: string, fallback: T): T => {
    const value = readOptional(field)
    return value === undefined ? fallback : (value as T)
  }
  const configuredSilence = (): SilenceMode | undefined => {
    const value = readOptional('silence')
    return isSilenceMode(value) ? value : undefined
  }
  const api = (): boolean => {
    const current = readOptional('api')
    if (typeof current === 'boolean') return current
    const legacy = readOptional('apiEnabled')
    if (typeof legacy === 'boolean') return legacy
    return parsed.data.api
  }
  return {
    get browser() {
      return read('browser', parsed.data.browser)
    },
    get silence() {
      return configuredSilence() ?? parsed.data.silence
    },
    get defaultFocusGateEnabled() {
      return read<boolean>('defaultFocusGateEnabled', DEFAULT_FOCUS_GATE_ENABLED)
    },
    get native() {
      return read('native', parsed.data.native)
    },
    get experimentalNativeJump() {
      return readOptional('experimentalNativeJump') === true
    },
    get debug() {
      return read('debug', parsed.data.debug)
    },
    get api() {
      return api()
    },
    get activeIntegrations() {
      return read('activeIntegrations', parsed.data.activeIntegrations)
    },
    readKind(kind) {
      return normalizeKindSetting(read('types', parsed.data.types), kind, configuredSilence())
    },
    get kindSettings() {
      return normalizeKindSettings(read('types', parsed.data.types), configuredSilence())
    },
  }
}

interface VolatileLike {
  get(): unknown
}

function isVolatile(value: unknown): value is VolatileLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'get' in value &&
    typeof (value as { get?: unknown }).get === 'function'
  )
}

function unwrap(value: unknown): unknown {
  return isVolatile(value) ? value.get() : value
}
