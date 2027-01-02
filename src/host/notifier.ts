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
import type { DeliveryPage } from '../domain/page-selection.ts'
import type { Delivery, Runtime } from '../shared/contract.ts'
import { type DeliveryId, makeDeliveryId } from '../shared/ids.ts'
import { isLoopbackHttpOrigin } from './advertised-origin.ts'
import type { PluginConfig } from './config.ts'
import {
  canFlushBrowser,
  displayBody,
  type NativeRefusal,
  type NotifyOptions,
  recheckNative,
  sessionIdOf,
  settingFor,
} from './delivery-policy.ts'
import { DESKTOP_OPEN_URL } from './desktop.ts'
import type { createDesktopActions } from './desktop-actions.ts'
import type { LoggerLike } from './dsh.ts'
import type { DeepLink } from './entry-url.ts'
import type { BrowserRecipient } from './issued-deliveries.ts'
import type { Metrics } from './metrics.ts'
import type { BackendResult, NotificationBackend, NotificationItem } from './native/backend.ts'
import { bindNativeJump } from './native-jump.ts'
import { isInconclusiveProbe } from './native-readiness.ts'
import type { PageRegistry } from './page-registry.ts'
import type { SseHub } from './sse-channel.ts'
import type { TokenService } from './token.ts'

export type { NotifyOptions } from './delivery-policy.ts'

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
  show: NotificationBackend['show']
}

/** Dependencies of the notifier. */
export interface NotifierDeps {
  readonly isDisposed?: () => boolean
  readonly desktop?: {
    issue(
      target: Extract<NotificationIntent['target'], { kind: 'session' }>,
    ): Promise<string | null>
    discard(ticket: string): Promise<void>
  }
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
  readonly onBrowserDelivered?: (deliveryId: DeliveryId, recipient: BrowserRecipient) => void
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

interface PreparedDelivery {
  readonly deliveryId: DeliveryId
  readonly tag: string
  readonly createdAtMs: number
}

/** A candidate has not yet consumed capacity or allocated a delivery ID. */
interface NativeCandidate {
  readonly kind: 'native'
  readonly intent: NotificationIntent
  readonly backend: NotificationBackend
  readonly laneReason: NativeReason | 'desktop-session'
}

type Resolution = { readonly kind: 'done'; readonly outcome: NotifyOutcome } | NativeCandidate

interface ProbedDelivery {
  readonly desktopTicket?: string
  readonly prepared: PreparedDelivery
  readonly probe: BackendResult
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
  runtime: Runtime,
): string | null {
  if (intent.target.kind === 'none' || backend.kind === 'macos-osascript') return null
  if (backend.kind === 'linux-dbus' && backend.clickStatus?.() === 'unsupported') return null
  if (runtime === 'desktop' && backend.kind === 'win32-toast') {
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
  // A listener can rebind while the signing service still has its first
  // audience. Keep the notification display-only in that case.
  const origin = deps.origin()
  if (origin !== deps.token.audience || new URL(origin).origin !== origin) return null
  const purpose =
    backend.kind === 'linux-dbus'
      ? runtime === 'desktop'
        ? 'linux-desktop'
        : 'linux-web'
      : 'windows-web'
  const token = deps.token.issue(intent.target, undefined, purpose)
  return `${origin}/dnotify/activate?t=${encodeURIComponent(token)}`
}

function refused(
  deps: NotifierDeps,
  intent: NotificationIntent,
  result: NativeRefusal,
): NotifyOutcome {
  if (result.lane === 'native') {
    deps.metrics.increment('dropped')
    deps.log.debug({ kind: intent.kind, reason: result.reason }, 'delivery.native-dropped')
  }
  return result
}

async function showNative(
  deps: NotifierDeps,
  delivery: NativeCandidate,
  { prepared, probe, desktopTicket }: ProbedDelivery,
  options: NotifyOptions | undefined,
): Promise<NotifyOutcome> {
  const { intent, backend, laneReason } = delivery
  if (!probe.ok) {
    // An inconclusive Windows probe permits one show for this intent. An OS
    // setting, registration, or helper failure is not retried as a show.
    if (!isInconclusiveProbe(backend, probe.reason)) {
      deps.metrics.increment('dropped')
      deps.log.warn({ reason: probe.reason, lane: laneReason }, 'delivery.native-disabled')
      return { lane: 'native', delivered: false, reason: 'unavailable' }
    }
    deps.log.warn({ reason: probe.reason, lane: laneReason }, 'delivery.native-probe-failed')
  }
  let activationUrl: string | null
  const runtime = deps.runtime()
  try {
    activationUrl = desktopTicket ? null : activationUrlFor(deps, intent, backend, runtime)
  } catch {
    deps.metrics.increment('dropped')
    deps.log.warn({ reason: 'origin-unavailable' }, 'delivery.native-failed')
    return { lane: 'native', delivered: false, reason: 'origin-unavailable' }
  }
  const jump =
    backend.kind === 'win32-toast' &&
    runtime === 'web' &&
    activationUrl &&
    deps.config.experimentalNativeJump === true &&
    isLoopbackHttpOrigin(activationUrl)
      ? bindNativeJump(
          deps.registry,
          deps.hub,
          intent.target,
          () =>
            deps.config.experimentalNativeJump === true &&
            deps.runtime() === runtime &&
            deps.token.audience === deps.origin() &&
            recheckNative(deps, intent, options) === null,
          deps.now,
        )
      : undefined
  const item = {
    ...nativeItem(deps, intent, prepared, activationUrl),
    ...(jump ? { nativeJump: jump } : {}),
    ...(desktopTicket ? { desktopTicket } : {}),
  }
  // Platform setup and process admission can both outlive the eligibility
  // check performed after probing. Only the backend knows the last safe instant.
  let withdrawal: NativeRefusal | null = null
  const refresh = (): string | null => {
    withdrawal = recheckNative(deps, intent, options)
    if (
      withdrawal === null &&
      ((desktopTicket && deps.runtime() !== 'desktop') ||
        (activationUrl !== null &&
          (deps.runtime() !== runtime ||
            (activationUrl !== DESKTOP_OPEN_URL && deps.origin() !== deps.token.audience))))
    ) {
      withdrawal = { lane: 'native', delivered: false, reason: 'activation-changed' }
    }
    return withdrawal === null ? displayBody(deps.config, intent) : null
  }
  let result: BackendResult
  try {
    result = await deps.native.show(item, refresh)
  } catch {
    result = { ok: false, reason: 'show-failed' }
  }
  // Registration status is shared and another toast may already have changed it.
  if (activationUrl?.startsWith('dsh-notify:') && (!result.ok || !result.actionAttached)) {
    deps.desktopActions?.forget(activationUrl)
  }
  if (!result.ok) {
    if (withdrawal) return refused(deps, intent, withdrawal)
    deps.metrics.increment('dropped')
    deps.log.warn(
      { deliveryId: item.deliveryId, reason: result.reason, lane: laneReason },
      'delivery.native-failed',
    )
    return { lane: 'native', delivered: false, reason: result.reason }
  }
  deps.metrics.increment('deliveries')
  deps.metrics.increment('native')
  // `lane` answers the question a browser notification would have raised:
  // why this event took the native channel at all.
  deps.log.info(
    { deliveryId: item.deliveryId, backend: backend.kind, kind: intent.kind, lane: laneReason },
    'delivery.native',
  )
  return { lane: 'native', delivered: true }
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
    onWritten: () =>
      deps.onBrowserDelivered?.(prepared.deliveryId, { pageId, targetKind: delivery.target.kind }),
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
  afterProbe?: ProbedDelivery,
  skipDesktop = false,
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
    preferDesktopNative:
      runtime === 'desktop' && deps.config.browser && preferDesktop(deps, afterProbe?.probe),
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

  // Only a verified Desktop host can replace its own page notification.
  if (
    !skipDesktop &&
    !afterProbe &&
    deps.desktop &&
    runtime === 'desktop' &&
    deps.config.native &&
    intent.target.kind === 'session' &&
    deps.native.backend?.kind === 'win32-toast' &&
    (lane.kind === 'native' ||
      (lane.page.hostDesktop && !deps.native.backend.desktopAlertsDisabled?.())) &&
    !deps.native.fallbackBlocked()
  ) {
    return { kind: 'native', intent, backend: deps.native.backend, laneReason: 'desktop-session' }
  }
  if (lane.kind === 'browser') {
    return {
      kind: 'done',
      outcome: sendBrowser(deps, intent, afterProbe?.prepared ?? prepare(deps), lane.page, options),
    }
  }

  if (lane.reason !== 'desktop-actions' || afterProbe !== undefined) {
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
    backend,
    laneReason: lane.reason,
  }
}

/** Re-select only before the first display attempt: never spill a failed show to another lane. */
async function deliverNative(
  deps: NotifierDeps,
  candidate: NativeCandidate,
  prepared: PreparedDelivery,
  options: NotifyOptions | undefined,
): Promise<NotifyOutcome> {
  if (
    candidate.laneReason === 'desktop-session' &&
    candidate.intent.target.kind === 'session' &&
    deps.desktop
  ) {
    let ticket: string | null = null
    try {
      ticket = await deps.desktop.issue(candidate.intent.target)
    } catch {
      deps.log.warn({ reason: 'ticket-unavailable' }, 'delivery.desktop-unavailable')
    }
    // Setup may race with a new frontmost session, a remote report or an opt-out.
    // Only a pre-show failure can fall back to another notification lane.
    const selected = resolve(deps, candidate.intent, options, undefined, !ticket)
    if (ticket) {
      let keep = false
      try {
        if (selected.kind === 'native' && selected.laneReason === 'desktop-session') {
          const result = await showNative(
            deps,
            selected,
            { prepared, probe: { ok: true }, desktopTicket: ticket },
            options,
          )
          keep =
            result.delivered || result.reason === 'toast-timeout' || result.reason === 'show-failed'
          return result
        }
      } finally {
        if (!keep)
          await deps.desktop
            .discard(ticket)
            .catch(() =>
              deps.log.warn({ reason: 'discard-failed' }, 'delivery.desktop-unavailable'),
            )
      }
    }
    if (selected.kind === 'done') return selected.outcome
    candidate = selected
  }
  const afterProbe = { prepared, probe: await deps.native.ensureAvailable() }
  let delivery = candidate
  if (candidate.laneReason === 'desktop-actions') {
    const resolved = resolve(deps, candidate.intent, options, afterProbe)
    if (resolved.kind === 'done') return resolved.outcome
    delivery = resolved
  } else {
    const refusal = recheckNative(deps, candidate.intent, options)
    if (refusal) return refused(deps, candidate.intent, refusal)
  }
  return showNative(deps, delivery, afterProbe, options)
}

// Covers the shared probe, platform preparation and display together. The
// platform's own limits can be tighter once preparation has completed.
const MAX_PENDING_NATIVE = 32

/** Both the synchronous API and the event listener use the same admission path. */
export function createNotifier(deps: NotifierDeps): Notifier {
  let pending = 0
  const dispatch = (
    intent: NotificationIntent,
    options?: NotifyOptions,
  ): NotifyOutcome | Promise<NotifyOutcome> => {
    const resolved = resolve(deps, intent, options)
    if (resolved.kind === 'done') return resolved.outcome
    if (pending >= MAX_PENDING_NATIVE) {
      return refused(deps, intent, { lane: 'native', delivered: false, reason: 'native-busy' })
    }
    const prepared = prepare(deps)
    pending += 1
    return deliverNative(deps, resolved, prepared, options)
      .catch((error: unknown): NotifyOutcome => {
        deps.metrics.increment('dropped')
        deps.log.warn(
          {
            deliveryId: prepared.deliveryId,
            error: error instanceof Error ? error.name : 'unknown',
          },
          'delivery.native-failed',
        )
        return { lane: 'native', delivered: false, reason: 'internal' }
      })
      .finally(() => {
        pending -= 1
      })
  }
  return {
    async notify(intent, options) {
      return dispatch(intent, options)
    },
    enqueue(intent, options) {
      const result = dispatch(intent, options)
      if (result instanceof Promise) return { lane: 'native', delivered: false, queued: true }
      return { ...result, queued: result.delivered }
    },
  }
}
