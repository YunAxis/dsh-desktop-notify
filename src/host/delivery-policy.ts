// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** Live delivery gates shared by admission, drain and native display. No I/O or counters. */
import type { NotificationIntent } from '../domain/notification.ts'
import { type DeliveryPage, isDeliverable } from '../domain/page-selection.ts'
import { mutedReceiverOf, silenceReason } from '../domain/silence.ts'
import type { Runtime } from '../shared/contract.ts'
import {
  CHATGPT_RELOGIN_KIND,
  EXTERNAL_KIND,
  MCP_FAILURE_KIND,
  type SilenceMode,
} from '../shared/kinds.ts'
import type { ClickTarget } from '../shared/target.ts'
import { type PluginConfig, readKindSetting } from './config.ts'
import type { PageRegistry } from './page-registry.ts'

interface PolicyContext {
  readonly config: PluginConfig
  readonly registry: Pick<PageRegistry, 'deliveryPages'>
  readonly native: { fallbackBlocked(): boolean }
  readonly now: () => number
  readonly runtime: () => Runtime
  readonly isDisposed?: () => boolean
}

export interface NativeRefusal {
  readonly lane: 'native' | 'silent'
  readonly delivered: false
  readonly reason: string
}

/** Per-call lane overrides. The external API uses both fields. */
export interface NotifyOptions {
  /** Override the silence policy for this call. */
  readonly silence?: SilenceMode
  /** Skip per-kind settings; external pushes have no DSH event row. */
  readonly skipKindSetting?: boolean
}

interface EffectiveSetting {
  readonly enabled: boolean
  readonly silence: SilenceMode
}

export function sessionIdOf(target: ClickTarget): string | null {
  return target.kind === 'session' ? target.sessionId : null
}

export function settingFor(
  config: PluginConfig,
  intent: NotificationIntent,
  options: NotifyOptions | undefined,
): EffectiveSetting {
  if (intent.kind === CHATGPT_RELOGIN_KIND || intent.kind === MCP_FAILURE_KIND) {
    return { enabled: config.activeIntegrations, silence: 'never' }
  }
  if (intent.kind === EXTERNAL_KIND) {
    // External pushes arrive only through the service, which always skips the
    // kind gate; the user's API switch still governs. A stray external intent
    // without the skip flag is treated as disabled rather than delivered
    // without a user-visible switch.
    return options?.skipKindSetting === true && config.api
      ? { enabled: true, silence: options.silence ?? 'session' }
      : { enabled: false, silence: 'never' }
  }
  if (options?.skipKindSetting === true) {
    return { enabled: true, silence: options.silence ?? 'session' }
  }
  return readKindSetting(config, intent.kind)
}

export function displayBody(config: PluginConfig, intent: NotificationIntent): string {
  return intent.unlinkedBody !== undefined && !config.activeIntegrations
    ? intent.unlinkedBody
    : intent.body
}

// A shared probe may outlive both permission to send and the original focus state.
export function recheckNative(
  deps: PolicyContext,
  intent: NotificationIntent,
  options: NotifyOptions | undefined,
): NativeRefusal | null {
  const drop = (reason: string): NativeRefusal => ({ lane: 'native', delivered: false, reason })
  if (deps.isDisposed?.()) return drop('unloaded')
  const setting = settingFor(deps.config, intent, options)
  if (!setting.enabled) return drop('kind-disabled')
  if (deps.native.fallbackBlocked()) return drop('remote-native-blocked')
  if (!deps.config.native) return drop('native-disabled')
  if (setting.silence === 'never' || deps.runtime() !== 'desktop') return null
  const reason = silenceReason(
    {
      mode: setting.silence,
      sessionId: sessionIdOf(intent.target),
      ...(intent.sessionIds === undefined ? {} : { sessionIds: intent.sessionIds }),
      pages: deps.registry.deliveryPages(),
      now: deps.now(),
    },
    true,
  )
  return reason === null ? null : { lane: 'silent', delivered: false, reason }
}

// Recheck only the selected receiver. A change in ranking never transfers a queued frame.
export function canFlushBrowser(
  deps: PolicyContext,
  intent: NotificationIntent,
  options: NotifyOptions | undefined,
  selected: DeliveryPage,
): boolean {
  if (deps.isDisposed?.() || !deps.config.browser) return false
  const setting = settingFor(deps.config, intent, options)
  if (!setting.enabled) return false
  const pages = deps.registry.deliveryPages()
  const current = pages.find((page) => page.pageId === selected.pageId)
  const now = deps.now()
  if (
    !current ||
    current.access !== selected.access ||
    current.receiverId !== selected.receiverId ||
    !isDeliverable(current, now)
  )
    return false
  const muted = mutedReceiverOf({
    mode: setting.silence,
    sessionId: sessionIdOf(intent.target),
    ...(intent.sessionIds === undefined ? {} : { sessionIds: intent.sessionIds }),
    pages,
    now,
  })
  return !muted?.(current)
}
