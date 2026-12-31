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
import type { Delivery, Runtime } from '../shared/contract.ts'
import { type DeliveryId, makeDeliveryId } from '../shared/ids.ts'
import { CHATGPT_RELOGIN_KIND, EXTERNAL_KIND, type SilenceMode } from '../shared/kinds.ts'
import type { ClickTarget } from '../shared/target.ts'
import { type PluginConfig, readKindSetting } from './config.ts'
import { DESKTOP_OPEN_URL } from './desktop.ts'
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
  /** Read or perform the delivery probe, independently of show observations. */
  ensureAvailable(): Promise<BackendResult>
  /** Show once and record what the backend actually reported. */
  show(item: NotificationItem): Promise<BackendResult>
}

/** Dependencies of the notifier. */
export interface NotifierDeps {
  readonly isDisposed?: () => boolean
  readonly registry: PageRegistry
  readonly hub: SseHub
  readonly token: TokenService
  readonly deepLink: DeepLink
  readonly metrics: Metrics
  readonly native: NativePort
  /** Only the local Windows desktop composition owns this port. */
  readonly desktop?: {
    issue(target: Extract<ClickTarget, { kind: 'session' }>): Promise<string | null>
    discard(ticket: string): Promise<void>
  }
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
  | { readonly kind: 'desktop'; readonly target: Extract<ClickTarget, { kind: 'session' }> }
  | {
      readonly kind: 'native'
      readonly intent: NotificationIntent
      readonly item: NotificationItem
      readonly backend: NotificationBackend
      readonly laneReason: NativeReason | 'desktop-session'
    }

function sessionIdOf(target: ClickTarget): string | null {
  return target.kind === 'session' ? target.sessionId : null
}

function settingFor(
  config: PluginConfig,
  intent: NotificationIntent,
  options: NotifyOptions | undefined,
): EffectiveSetting {
  if (intent.kind === CHATGPT_RELOGIN_KIND) {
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

function nativeItem(
  intent: NotificationIntent,
  prepared: PreparedDelivery,
  activationUrl: string | null,
  iconPath: string | null | undefined,
): NotificationItem {
  return {
    deliveryId: prepared.deliveryId,
    title: intent.title,
    body: intent.body,
    tag: prepared.tag,
    activationUrl,
    iconPath: iconPath ?? null,
    targetKind: intent.target.kind,
    createdAtMs: prepared.createdAtMs,
  }
}

function activationUrlFor(
  deps: NotifierDeps,
  intent: NotificationIntent,
  backend: NotificationBackend,
): string | null {
  // A Windows Desktop toast must not open the default browser. The shell's
  // only registered entrance is `dsh://open`; a durable session has already
  // taken the separate ticket path before this legacy fallback. When the
  // entrance is known to be missing the toast still displays without one:
  // a launch that cannot work only pretends the click is alive.
  if (deps.runtime() === 'desktop' && backend.kind === 'win32-toast') {
    return backend.launchStatus?.() === 'unavailable' ? null : DESKTOP_OPEN_URL
  }
  const token = deps.token.issue(intent.target)
  return `${deps.origin().replace(/\/+$/, '')}/dnotify/activate?t=${encodeURIComponent(token)}`
}

async function showNative(
  deps: NotifierDeps,
  intent: NotificationIntent,
  item: NotificationItem,
  backend: NotificationBackend,
  laneReason: NativeReason | 'desktop-session',
  options: NotifyOptions | undefined,
): Promise<BackendResult> {
  // Durable sessions already probed their own identity, not the legacy AUMID.
  const probe = item.desktopTicket ? { ok: true as const } : await deps.native.ensureAvailable()
  // A shared probe may outlive the plugin or the user's permission to send.
  if (deps.isDisposed?.()) {
    deps.metrics.increment('dropped')
    return { ok: false, reason: 'unloaded' }
  }
  if (!settingFor(deps.config, intent, options).enabled) {
    deps.metrics.increment('dropped')
    return { ok: false, reason: 'kind-disabled' }
  }
  if (deps.native.fallbackBlocked()) {
    deps.metrics.increment('dropped')
    deps.log.debug(
      { kind: intent.kind, reason: 'remote-native-blocked' },
      'delivery.native-dropped',
    )
    return { ok: false, reason: 'remote-native-blocked' }
  }
  if (!deps.config.native) {
    deps.metrics.increment('dropped')
    deps.log.debug({ kind: intent.kind, reason: 'native-disabled' }, 'delivery.native-dropped')
    return { ok: false, reason: 'native-disabled' }
  }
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
  // The first Windows probe is what learns whether `dsh://` exists. The item
  // was assembled before that probe, so re-read the status here and drop a
  // now-known-dead launch target without dropping the toast itself.
  const shownItem =
    deps.runtime() === 'desktop' &&
    backend.kind === 'win32-toast' &&
    item.activationUrl === DESKTOP_OPEN_URL &&
    backend.launchStatus?.() === 'unavailable'
      ? { ...item, activationUrl: null }
      : item
  const result = await deps.native.show(shownItem)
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
  pageId: string,
): NotifyOutcome {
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
    body: intent.body,
    tag: prepared.tag,
    createdAtMs: prepared.createdAtMs,
    deepLink,
  }
  deps.log.debug({ lane: 'browser', pageId, kind: intent.kind }, 'lane.decided')
  // Issuance follows the actual response write, not merely acceptance into a
  // backpressure queue: a frame dropped before a drain was never delivered and
  // must not make its delivery id eligible for acks.
  const onWritten = (): void => {
    try {
      deps.onBrowserDelivered?.(prepared.deliveryId)
    } catch {
      // Ack issuance tracking is diagnostic and must not undo a sent delivery.
    }
  }
  const sendResult = deps.hub.sendDelivery(pageId, delivery, onWritten)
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

/**
 * Decide one intent's lane.
 *
 * Everything up to the native show happens here, once: the browser lane is
 * delivered, and every refusal returns an outcome. A native result leaves the
 * show to the caller, because `notify()` awaits it while `enqueue()` does not.
 */
function resolve(
  deps: NotifierDeps,
  intent: NotificationIntent,
  options: NotifyOptions | undefined,
  desktopTicket?: string | null,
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
  const lane = decideLane({
    runtime: deps.runtime(),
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

  const backend = deps.native.backend
  if (
    desktopTicket !== null &&
    deps.desktop &&
    intent.target.kind === 'session' &&
    deps.runtime() === 'desktop' &&
    deps.config.native &&
    backend?.kind === 'win32-toast' &&
    (lane.kind === 'native' ||
      deps.registry.nativeDesktopPages().some((page) => page.pageId === lane.pageId)) &&
    !deps.native.fallbackBlocked()
  ) {
    if (desktopTicket === undefined) return { kind: 'desktop', target: intent.target }
    const item = nativeItem(intent, prepare(deps), null, deps.iconPath)
    return {
      kind: 'native',
      intent,
      item: { ...item, desktopTicket },
      backend,
      laneReason: 'desktop-session',
    }
  }

  const prepared = prepare(deps)

  if (lane.kind === 'browser') {
    return { kind: 'done', outcome: sendBrowser(deps, intent, prepared, lane.pageId) }
  }

  deps.log.debug({ lane: 'native', reason: lane.reason, kind: intent.kind }, 'lane.decided')
  if (!deps.config.native) {
    deps.metrics.increment('dropped')
    deps.log.warn({ reason: 'native-disabled' }, 'delivery.native-disabled')
    return {
      kind: 'done',
      outcome: { lane: 'native', delivered: false, reason: 'native-disabled' },
    }
  }
  if (backend === null) {
    deps.metrics.increment('dropped')
    deps.log.warn({ reason: 'backend-missing' }, 'delivery.native-disabled')
    return {
      kind: 'done',
      outcome: { lane: 'native', delivered: false, reason: 'backend-missing' },
    }
  }

  let activationUrl: string | null = null
  if (intent.target.kind !== 'none') {
    try {
      activationUrl = activationUrlFor(deps, intent, backend)
    } catch {
      deps.metrics.increment('dropped')
      deps.log.warn({ reason: 'origin-unavailable' }, 'delivery.native-failed')
      return {
        kind: 'done',
        outcome: { lane: 'native', delivered: false, reason: 'origin-unavailable' },
      }
    }
  }

  const item = nativeItem(intent, prepared, activationUrl, deps.iconPath)
  return { kind: 'native', intent, item, backend, laneReason: lane.reason }
}

/** Re-evaluate focus, preferences and locality after asynchronous preparation.
 * A legacy lane can be selected only before attempting the first OS show. */
async function deliver(
  deps: NotifierDeps,
  intent: NotificationIntent,
  initial: Exclude<Resolution, { kind: 'done' }>,
  options: NotifyOptions | undefined,
): Promise<NotifyOutcome> {
  let resolved: Resolution = initial
  if (initial.kind === 'desktop') {
    let ticket: string | null = null
    try {
      ticket = (await deps.desktop?.issue(initial.target)) ?? null
    } catch {
      deps.log.warn({ reason: 'ticket-unavailable' }, 'delivery.desktop-unavailable')
    }
    resolved = resolve(deps, intent, options, ticket)
    if (ticket && (resolved.kind !== 'native' || resolved.item.desktopTicket !== ticket)) {
      await deps.desktop?.discard(ticket)
    }
    if (resolved.kind === 'done') return resolved.outcome
  }
  if (resolved.kind !== 'native') throw new Error('unresolved notification')
  const shown = await showNative(
    deps,
    intent,
    resolved.item,
    resolved.backend,
    resolved.laneReason,
    options,
  )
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
      return deliver(deps, intent, resolved, options)
    },

    enqueue(intent, options) {
      const resolved = resolve(deps, intent, options)
      if (resolved.kind === 'done') {
        return { ...resolved.outcome, queued: resolved.outcome.delivered }
      }
      void deliver(deps, intent, resolved, options).catch((error: unknown) => {
        deps.metrics.increment('dropped')
        deps.log.warn(
          {
            ...(resolved.kind === 'native' ? { deliveryId: resolved.item.deliveryId } : {}),
            error: error instanceof Error ? error.name : 'unknown',
          },
          'delivery.native-failed',
        )
      })
      return { lane: 'native', delivered: false, queued: true }
    },
  }
}
