// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The notification vocabulary shared by the host, the domain, and the plugin
 * page.
 *
 * This module is a leaf: it has no imports, so both the host configuration
 * and the browser bundle can use one list. Keeping the list here prevents the
 * settings page from offering a switch the notifier does not understand.
 */

/** The silence policies a notification kind may choose. */
export const SILENCE_MODES = ['session', 'tab', 'never'] as const

/** One configured silence policy. */
export type SilenceMode = (typeof SILENCE_MODES)[number]

/** DSH event kinds visible in the per-kind settings. */
export const NOTIFICATION_KINDS = [
  'startup',
  'turn-end',
  'terminal',
  'approval-asked',
  'question',
  'denied',
  'job-settled',
  'team-task',
  'compaction-end',
  'subagent-end',
  'goal-changed',
  'schedule',
  'ralph',
  'timeline',
] as const

/** One kind of notifying event. */
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number]

/**
 * Kind used only by the external `desktopNotify` service.
 *
 * It is deliberately not in {@link NOTIFICATION_KINDS}: the plugin page offers
 * one row per DSH event, and an external push is not a DSH event. The notifier
 * still needs an intent kind for logging and for the one shared delivery path.
 */
export const EXTERNAL_KIND = 'external' as const

/** The optional account integration is not a per-kind setting or an API push. */
export const CHATGPT_RELOGIN_KIND = 'chatgpt-relogin' as const

/** Connection failures come from the optional MCP manager integration. */
export const MCP_FAILURE_KIND = 'mcp-failure' as const

/** The kind of a DSH event, active integration, or external push. */
export type IntentKind =
  | NotificationKind
  | typeof CHATGPT_RELOGIN_KIND
  | typeof MCP_FAILURE_KIND
  | typeof EXTERNAL_KIND

/** One row of the per-kind configuration. */
export interface KindSetting {
  readonly kind: NotificationKind
  readonly enabled: boolean
  readonly silence: SilenceMode
}

/** Default behavior of one kind before any profile setting exists. */
const KIND_DEFAULTS: Readonly<
  Record<NotificationKind, { readonly enabled: boolean; readonly silence: SilenceMode }>
> = {
  startup: { enabled: true, silence: 'never' },
  'turn-end': { enabled: true, silence: 'session' },
  terminal: { enabled: true, silence: 'session' },
  'approval-asked': { enabled: true, silence: 'session' },
  question: { enabled: true, silence: 'session' },
  denied: { enabled: true, silence: 'session' },
  // Background jobs are the noisiest kind and are opt-in; when enabled they
  // stay quiet while any DSH page is focused, not only the job's own session.
  'job-settled': { enabled: false, silence: 'tab' },
  'team-task': { enabled: true, silence: 'session' },
  'compaction-end': { enabled: true, silence: 'session' },
  'subagent-end': { enabled: true, silence: 'session' },
  'goal-changed': { enabled: true, silence: 'session' },
  schedule: { enabled: true, silence: 'session' },
  ralph: { enabled: true, silence: 'session' },
  timeline: { enabled: true, silence: 'session' },
}

/**
 * The behavior before per-kind settings existed, except background jobs: a
 * fresh profile starts with that one quiet. Unknown rows in an old profile are
 * ignored rather than trusted.
 */
export const DEFAULT_KIND_SETTINGS: readonly KindSetting[] = NOTIFICATION_KINDS.map((kind) => ({
  kind,
  ...KIND_DEFAULTS[kind],
}))

/** Kinds whose silence policy is fixed: they have no session/tab to watch. */
export function isFixedNeverSilence(kind: NotificationKind): boolean {
  return kind === 'startup'
}

/** Whether a string names a kind this version can deliver. */
export function isNotificationKind(value: unknown): value is NotificationKind {
  return typeof value === 'string' && (NOTIFICATION_KINDS as readonly string[]).includes(value)
}

/** Whether a value is one of the accepted silence policies. */
export function isSilenceMode(value: unknown): value is SilenceMode {
  return typeof value === 'string' && (SILENCE_MODES as readonly string[]).includes(value)
}

/**
 * v2 setting names that map onto a v3 kind with the same meaning.
 *
 * Only renamed rows are aliases; names shared by v2 and v3 are explicit kinds.
 * v2 `ask` was the question prompt, and `denied` the automatic rejection.
 */
const LEGACY_KIND_ALIASES: Readonly<Record<string, NotificationKind>> = {
  task: 'turn-end',
  ask: 'question',
  subagent: 'subagent-end',
  goal: 'goal-changed',
  jobs: 'job-settled',
  team: 'team-task',
  compaction: 'compaction-end',
}

function settingFromRow(
  kind: NotificationKind,
  row: Record<string, unknown> | undefined,
  fallbackSilence?: SilenceMode,
): KindSetting {
  const fallback = KIND_DEFAULTS[kind]
  return {
    kind,
    enabled: typeof row?.enabled === 'boolean' ? row.enabled : fallback.enabled,
    silence: isFixedNeverSilence(kind)
      ? 'never'
      : isSilenceMode(row?.silence)
        ? row.silence
        : (fallbackSilence ?? fallback.silence),
  }
}

function legacyKind(value: unknown): NotificationKind | undefined {
  return typeof value === 'string' && Object.hasOwn(LEGACY_KIND_ALIASES, value)
    ? LEGACY_KIND_ALIASES[value]
    : undefined
}

/** Read one live row without materializing the other kinds. Last explicit row wins. */
export function normalizeKindSetting(
  raw: unknown,
  kind: NotificationKind,
  fallbackSilence?: SilenceMode,
): KindSetting {
  let legacy: Record<string, unknown> | undefined
  if (Array.isArray(raw)) {
    for (let i = raw.length - 1; i >= 0; i--) {
      const row = raw[i] as Record<string, unknown> | null
      if (typeof row !== 'object' || row === null) continue
      if (row.kind === kind) return settingFromRow(kind, row, fallbackSilence)
      if (legacy === undefined && legacyKind(row.kind) === kind) legacy = row
    }
  }
  return settingFromRow(kind, legacy, fallbackSilence)
}

/**
 * Normalize an accepted `types` value into exactly one row per known kind.
 *
 * A missing row falls back to that kind's default. When the caller passes a
 * top-level fallback, it is used only where a row does not set `silence`; an
 * unset top-level fallback leaves the kind's own default in place. A malformed
 * row is skipped instead of failing the whole plugin, because a settings file
 * is user-editable and one typo must not silence every notification. v2 rows
 * whose meaning survived are carried over, so upgrading does not silently
 * re-enable the kinds the user had switched off.
 */
export function normalizeKindSettings(
  raw: unknown,
  fallbackSilence?: SilenceMode,
): readonly KindSetting[] {
  const explicit = new Map<NotificationKind, Record<string, unknown>>()
  let aliases: Map<NotificationKind, Record<string, unknown>> | undefined
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry !== 'object' || entry === null) continue
      const row = entry as Record<string, unknown>
      const kind = row.kind
      if (isNotificationKind(kind)) {
        explicit.set(kind, row)
        continue
      }
      const alias = legacyKind(kind)
      if (alias !== undefined) {
        aliases ??= new Map()
        aliases.set(alias, row)
      }
    }
  }

  // Normalize only the winning row. Explicit names take precedence over aliases.
  return NOTIFICATION_KINDS.map((kind) =>
    settingFromRow(kind, explicit.get(kind) ?? aliases?.get(kind), fallbackSilence),
  )
}

/** Read one kind's setting, falling back to that kind's default. */
export function kindSettingOf(
  settings: readonly KindSetting[],
  kind: NotificationKind,
  fallbackSilence: SilenceMode = 'session',
): KindSetting {
  for (const row of settings) {
    if (row.kind === kind && isFixedNeverSilence(kind)) return { ...row, silence: 'never' }
    if (row.kind === kind) return row
  }
  return {
    kind,
    enabled: KIND_DEFAULTS[kind].enabled,
    silence: isFixedNeverSilence(kind) ? 'never' : fallbackSilence,
  }
}
