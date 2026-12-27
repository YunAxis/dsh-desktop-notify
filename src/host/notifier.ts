// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The one place a notification intent becomes a delivery.
 *
 * The lane is decided once, before the channel is touched. A browser write
 * that fails is dropped — it is never retried on the native channel — because
 * the second attempt is exactly the "one event, two notifications" failure
 * this design forbids.
 *
 * `notify()` waits for the channel so host events can be logged with the real
 * result. `enqueue()` accepts the intent immediately and lets a native `show()`
 * finish in the background; the external API uses it because v2's service
 * returned a synchronous `queued` result. Both entry points share one
 * resolution: only the native terminal step and the returned flags differ.
 */

import { decideLane, type NativeReason } from '../domain/lane.ts'
import type { NotificationIntent } from '../domain/notification.ts'
import { type DeliveryPage, isDeliverable } from '../domain/page-selection.ts'
import { mutedReceiverOf, silenceReason } from '../domain/silence.ts'
import type { Delivery, Runtime } from '../shared/contract.ts'
import { type DeliveryId, makeDeliveryId } from '../shared/ids.ts'
import {
  CHATGPT_RELOGIN_KIND,
  EXTERNAL_KIND,
  MCP_FAILURE_KIND,
  type SilenceMode,
} from '../shared/kinds.ts'
import type { ClickTarget } from '../shared/target.ts'
import { type PluginConfig, readKindSetting } from './config.ts'
import { DESKTOP_OPEN_URL } from './desktop.ts'
import type { createDesktopActions } from './desktop-actions.ts'
import type { LoggerLike } from './dsh.ts'
import type { DeepLink } from './entry-url.ts'
import type { Metrics } from './metrics.ts'
import type { BackendResult, NotificationBackend, NotificationItem } from './native/backend.ts'
import { isInconclusiveProbe } from './native-readiness.ts'
import type { PageRegistry } from './page-registry.ts'
import type { SseHub } from './sse-channel.ts'
import type { TokenService } from './token.ts'

/** The native channel as the notifier sees it. */
export interface NativePort {
  readonly backend: NotificationBackend | null
  /** Whether the current deployment or earlier remote traffic blocks native fallback. */
  fallbackBlocked(): boolean
  /** After a failed native show, keep a usable desktop page for the next event. */
  preferDesktop?(): boolean
  /** Read or perform the delivery probe, independently of show observations. */
  ensureAvailable(): Promise<BackendResult>
  /** Show once and record what the backend actually reported. */
  show(item: NotificationItem): Promise<BackendResult>
}

/** Dependencies of the notifier. */
export interface NotifierDeps {
  readonly isDisposed?: () => boolean
  readonly desktopActions?: Pick<ReturnType<typeof createDesktopActions>, 'issue' | 'forget'>
  readonly registry: PageRegistry
  readonly hub: SseHub
  readonly token: TokenService
  readonly deepLink: DeepLink
  readonly metrics: Metrics
  readonly native: NativePort
  readonly config: PluginConfig
  readonly now: () => number
  readonly log: LoggerLike
  readonly runtime: () => Runtime
  readonly origin: () => string
  /** Absolute PNG path used as the native notification logo. */
  readonly iconPath?: string | null
  readonly makeDeliveryId?: () => DeliveryId
  /** Called when a browser delivery frame is actually written, for ack issuance tracking. */
  readonly onBrowserDelivered?: (deliveryId: DeliveryId) => void
}

/** Per-call lane overrides. The external API uses both fields. */
export interface NotifyOptions {
  /** Override the silence policy for this call. */
  readonly silence?: SilenceMode
  /** Skip per-kind settings; external pushes have no DSH event row. */
  readonly skipKindSetting?: boolean
}

/** What one intent produced. */
export interface NotifyOutcome {
  readonly lane: 'browser' | 'native' | 'silent'
  readonly delivered: boolean
  /** Set by `enqueue()`: native display continues after the call returns. */
  readonly queued?: boolean
  readonly reason?: string
}

/** The notifier port. */
export interface Notifier {
  notify(intent: NotificationIntent, options?: NotifyOptions): Promise<NotifyOutcome>
  enqueue(intent: NotificationIntent, options?: NotifyOptions): NotifyOutcome
}

interface EffectiveSetting {
  readonly enabled: boolean
  readonly silence: SilenceMode
}

interface PreparedDelivery {
  readonly deliveryId: DeliveryId
  readonly tag: string
  readonly createdAtMs: number
}

/**
 * What one intent resolved to: a final outcome, or an item the caller must
 * show on the native channel itself.
 */
type Resolution =
  | { readonly kind: 'done'; readonly outcome: NotifyOutcome }
  | {
      readonly kind: 'native'
      readonly intent: NotificationIntent
      readonly prepared: PreparedDelivery
      readonly backend: NotificationBackend
      readonly laneReason: NativeReason
    }

function sessionIdOf(target: ClickTarget): string | null {
  return target.kind === 'session' ? target.sessionId : null
}

function settingFor(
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

function prepare(deps: NotifierDeps): PreparedDelivery {
  const deliveryId = deps.makeDeliveryId === undefined ? makeDeliveryId() : deps.makeDeliveryId()
  return {
    deliveryId,
    tag: `ddn:${deliveryId}`,
    createdAtMs: deps.now(),
  }
}

function displayBody(config: PluginConfig, intent: NotificationIntent): string {
  return intent.unlinkedBody !== undefined && !config.activeIntegrations
    ? intent.unlinkedBody
    : intent.body
}

function nativeItem(
  deps: NotifierDeps,
  intent: NotificationIntent,
  prepared: PreparedDelivery,
  activationUrl: string | null,
): NotificationItem {
  return {
    deliveryId: prepared.deliveryId,
    title: intent.title,
    body: displayBody(deps.config, intent),
    tag: prepared.tag,
    activationUrl,
    iconPath: deps.iconPath ?? null,
    targetKind: intent.target.kind,
    createdAtMs: prepared.createdAtMs,
  }
}

function activationUrlFor(
  deps: NotifierDeps,
  intent: NotificationIntent,
  backend: NotificationBackend,
): string | null {
  if (intent.target.kind === 'none') return null
  if (backend.kind === 'linux-dbus' && backend.clickStatus?.() === 'unsupported') return null
  if (deps.runtime() === 'desktop' && backend.kind === 'win32-toast') {
    const fallback = backend.launchStatus?.() === 'unavailable' ? null : DESKTOP_OPEN_URL
    if (
      intent.target.kind === 'url' ||
      !deps.desktopActions ||
      backend.clickStatus?.() === 'unsupported' ||
      (intent.target.kind === 'page' && intent.target.page === 'settings-plugins')
    )
      return fallback
    try {
      return deps.desktopActions.issue(deps.origin(), intent.target) ?? fallback
    } catch {
      return fallback
    }
  }
  const token = deps.token.issue(intent.target)
  return `${deps.origin().replace(/\/+$/, '')}/dnotify/activate?t=${encodeURIComponent(token)}`
}

// A shared probe may outlive both permission to send and the original focus state.
function recheckNative(
  deps: NotifierDeps,
  intent: NotificationIntent,
  options: NotifyOptions | undefined,
): NotifyOutcome | null {
  const drop = (reason: string): NotifyOutcome => {
    deps.metrics.increment('dropped')
    deps.log.debug({ kind: intent.kind, reason }, 'delivery.native-dropped')
    return { lane: 'native', delivered: false, reason }
  }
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

async function showNative(
  deps: NotifierDeps,
  delivery: Extract<Resolution, { kind: 'native' }>,
  probe: BackendResult,
): Promise<BackendResult> {
  const { intent, backend, prepared, laneReason } = delivery
  if (!probe.ok) {
    // An inconclusive Windows probe permits one show for this intent. An OS
    // setting, registration, or helper failure is not retried as a show.
    if (!isInconclusiveProbe(backend, probe.reason)) {
      deps.metrics.increment('dropped')
      deps.log.warn({ reason: probe.reason, lane: laneReason }, 'delivery.native-disabled')
      return { ok: false, reason: 'unavailable' }
    }
    deps.log.warn({ reason: probe.reason, lane: laneReason }, 'delivery.native-probe-failed')
  }
  let activationUrl: string | null
  try {
    activationUrl = activationUrlFor(deps, intent, backend)
  } catch {
    deps.metrics.increment('dropped')
    deps.log.warn({ reason: 'origin-unavailable' }, 'delivery.native-failed')
    return { ok: false, reason: 'origin-unavailable' }
  }
  const item = nativeItem(deps, intent, prepared, activationUrl)
  const result = await deps.native
    .show(item)
    .catch(() => ({ ok: false, reason: 'show-failed' }) as const)
  if (
    activationUrl?.startsWith('dsh-notify:') &&
    (!result.ok || backend.clickStatus?.() === 'failed')
  ) {
    deps.desktopActions?.forget(activationUrl)
  }
  if (!result.ok) {
    deps.metrics.increment('dropped')
    deps.log.warn(
      { deliveryId: item.deliveryId, reason: result.reason, lane: laneReason },
      'delivery.native-failed',
    )
    return { ok: false, reason: result.reason }
  }
  deps.metrics.increment('deliveries')
  deps.metrics.increment('native')
  // `lane` answers the question a browser notification would have raised:
  // why this event took the native channel at all.
  deps.log.info(
    { deliveryId: item.deliveryId, backend: backend.kind, kind: intent.kind, lane: laneReason },
    'delivery.native',
  )
  return { ok: true }
}

// Recheck only the selected receiver. A change in ranking never transfers a queued frame.
function canFlushBrowser(
  deps: NotifierDeps,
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

/**
 * Send one browser-lane delivery.
 *
 * A failed deep-link build or a vanished page is final: the intent is never
 * retried on the native channel.
 */
function sendBrowser(
  deps: NotifierDeps,
  intent: NotificationIntent,
  prepared: PreparedDelivery,
  selected: DeliveryPage,
  options: NotifyOptions | undefined,
): NotifyOutcome {
  const { pageId } = selected
  let deepLink: string
  try {
    // The page that receives this delivery already holds a session; putting
    // the process entry credential into its history or service-worker data
    // would only widen the exposure window.
    deepLink = deps.deepLink(intent.target)
  } catch {
    deps.metrics.increment('dropped')
    deps.log.warn({ reason: 'origin-unavailable' }, 'delivery.browser-dropped')
    return { lane: 'browser', delivered: false, reason: 'origin-unavailable' }
  }
  const delivery: Delivery = {
    deliveryId: prepared.deliveryId,
    target: intent.target,
    title: intent.title,
    body: displayBody(deps.config, intent),
    tag: prepared.tag,
    createdAtMs: prepared.createdAtMs,
    deepLink,
  }
  deps.log.debug({ lane: 'browser', pageId, kind: intent.kind }, 'lane.decided')
  const sendResult = deps.hub.sendDelivery(pageId, delivery, {
    onWritten: () => deps.onBrowserDelivered?.(prepared.deliveryId),
    refresh: () => {
      if (!canFlushBrowser(deps, intent, options, selected)) return null
      const body = displayBody(deps.config, intent)
      return body === delivery.body ? delivery : { ...delivery, body }
    },
  })
  if (sendResult !== 'sent') {
    const reason =
      sendResult === 'missing'
        ? 'page-gone'
        : sendResult === 'too-large'
          ? 'payload-too-large'
          : 'page-busy'
    deps.metrics.increment('dropped')
    deps.log.warn(
      { lane: 'browser', pageId, cause: sendResult, reason },
      'delivery.browser-dropped',
    )
    return { lane: 'browser', delivered: false, reason }
  }
  deps.metrics.increment('deliveries')
  deps.metrics.increment('browser')
  deps.log.info({ deliveryId: prepared.deliveryId, pageId, kind: intent.kind }, 'delivery.browser')
  return { lane: 'browser', delivered: true }
}

/** Only a Linux default action is a body click. A Windows button is not a substitute. */
function preferDesktop(deps: NotifierDeps, probe?: BackendResult): boolean {
  const { backend } = deps.native
  if (!deps.config.native || backend?.kind !== 'linux-dbus' || probe?.ok === false) return false
  if (deps.native.preferDesktop?.() === false) return false
  const click = backend.clickStatus?.()
  return click === 'ready' || (click === 'pending' && probe === undefined)
}

/** A desktop candidate is provisional until its on-demand probe completes. */
function resolve(
  deps: NotifierDeps,
  intent: NotificationIntent,
  options: NotifyOptions | undefined,
  probe?: BackendResult,
  prepared?: PreparedDelivery,
): Resolution {
  if (deps.isDisposed?.()) {
    return { kind: 'done', outcome: { lane: 'silent', delivered: false, reason: 'unloaded' } }
  }
  const setting = settingFor(deps.config, intent, options)
  if (!setting.enabled) {
    deps.log.debug({ kind: intent.kind }, 'lane.kind-disabled')
    return {
      kind: 'done',
      outcome: { lane: 'silent', delivered: false, reason: 'kind-disabled' },
    }
  }
  const runtime = deps.runtime()
  const lane = decideLane({
    runtime,
    preferDesktopNative: runtime === 'desktop' && deps.config.browser && preferDesktop(deps, probe),
    sessionId: sessionIdOf(intent.target),
    ...(intent.sessionIds === undefined ? {} : { sessionIds: intent.sessionIds }),
    mode: setting.silence,
    browser: deps.config.browser,
    pages: deps.registry.deliveryPages(),
    nativeFallbackBlocked: () => deps.native.fallbackBlocked(),
    now: deps.now(),
  })

  if (lane.kind === 'silent') {
    deps.log.debug({ lane: 'silent', reason: lane.reason, kind: intent.kind }, 'lane.decided')
    return { kind: 'done', outcome: { lane: 'silent', delivered: false, reason: lane.reason } }
  }

  if (lane.kind === 'blocked') {
    deps.metrics.increment('dropped')
    deps.log.debug(
      { kind: intent.kind, reason: lane.reason, cause: lane.cause },
      'delivery.browser-dropped',
    )
    return { kind: 'done', outcome: { lane: 'browser', delivered: false, reason: lane.reason } }
  }

  if (lane.kind === 'browser') {
    return {
      kind: 'done',
      outcome: sendBrowser(deps, intent, prepared ?? prepare(deps), lane.page, options),
    }
  }

  if (lane.reason !== 'desktop-actions' || probe !== undefined) {
    deps.log.debug({ lane: 'native', reason: lane.reason, kind: intent.kind }, 'lane.decided')
  }
  if (!deps.config.native) {
    deps.metrics.increment('dropped')
    deps.log.warn({ reason: 'native-disabled' }, 'delivery.native-disabled')
    return {
      kind: 'done',
      outcome: { lane: 'native', delivered: false, reason: 'native-disabled' },
    }
  }
  const backend = deps.native.backend
  if (backend === null) {
    deps.metrics.increment('dropped')
    deps.log.warn({ reason: 'backend-missing' }, 'delivery.native-disabled')
    return {
      kind: 'done',
      outcome: { lane: 'native', delivered: false, reason: 'backend-missing' },
    }
  }

  return {
    kind: 'native',
    intent,
    prepared: prepared ?? prepare(deps),
    backend,
    laneReason: lane.reason,
  }
}

/** Re-select only before the first display attempt: never spill a failed show to another lane. */
async function deliverNative(
  deps: NotifierDeps,
  candidate: Extract<Resolution, { kind: 'native' }>,
  options: NotifyOptions | undefined,
): Promise<NotifyOutcome> {
  const probe = await deps.native.ensureAvailable()
  let delivery = candidate
  if (candidate.laneReason === 'desktop-actions') {
    const resolved = resolve(deps, candidate.intent, options, probe, candidate.prepared)
    if (resolved.kind === 'done') return resolved.outcome
    delivery = resolved
  } else {
    const refusal = recheckNative(deps, candidate.intent, options)
    if (refusal) return refusal
  }
  const shown = await showNative(deps, delivery, probe)
  return shown.ok
    ? { lane: 'native', delivered: true }
    : { lane: 'native', delivered: false, reason: shown.reason }
}

/** Build the notifier. */
export function createNotifier(deps: NotifierDeps): Notifier {
  return {
    async notify(intent, options) {
      const resolved = resolve(deps, intent, options)
      if (resolved.kind === 'done') return resolved.outcome
      return deliverNative(deps, resolved, options)
    },

    enqueue(intent, options) {
      const resolved = resolve(deps, intent, options)
      if (resolved.kind === 'done') {
        return { ...resolved.outcome, queued: resolved.outcome.delivered }
      }
      void deliverNative(deps, resolved, options).catch((error: unknown) => {
        deps.metrics.increment('dropped')
        deps.log.warn(
          {
            deliveryId: resolved.prepared.deliveryId,
            error: error instanceof Error ? error.name : 'unknown',
          },
          'delivery.native-failed',
        )
      })
      return { lane: 'native', delivered: false, queued: true }
    },
  }
}
