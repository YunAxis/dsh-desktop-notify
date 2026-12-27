// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The browser half of the plugin.
 *
 * A page owns one presence reporter and delivery stream. Page notifications
 * keep their click handler in the page; web browsers without that surface
 * can use the plugin's dedicated service worker.
 */

import {
  type AckReport,
  type AckResult,
  CLIENT_HEADER,
  CLIENT_HEADER_VALUE,
  type Delivery,
  type Runtime,
} from '../shared/contract.ts'
import { makePageId } from '../shared/ids.ts'
import { createBrowserPreferences } from './browser-preferences.ts'
import { confirmChatGptRelogin } from './chatgpt-relogin.ts'
import { readDeepLink, withoutDeepLink } from './deeplink.ts'
import { asClientContext, type SessionsLike, serviceOf } from './dsh-ctx.ts'
import { createEventStream } from './event-stream.ts'
import { isFirefoxOnWindows } from './firefox-pref.ts'
import type { NavigateOutcome } from './navigate.ts'
import { createNavigationQueue } from './navigation-queue.ts'
import { createNotificationSounds } from './notification-sound.ts'
import {
  createPageNotifier,
  type PageNotificationFailure,
  type PageNotifier,
  pageLaneUnavailable,
} from './page-notify.ts'
import { createPagePipeline } from './page-pipeline.ts'
import { installPermissionPrompt } from './permission-prompt.ts'
import {
  readPermissionState,
  requestNotificationPermission,
  watchPermission,
} from './permission-state.ts'
import { createPresence, type Presence } from './presence.ts'
import { raiseDesktopWindow } from './raise.ts'
import { createReceiver } from './receiver.ts'
import { postPageReport } from './report.ts'
import { detectRuntime } from './runtime.ts'
import { createSessionTracker } from './session-tracker.ts'
import { type ReactLike, registerSettingsUi } from './settings-ui.ts'
import { reportStartup } from './startup.ts'
import { createNotificationWorker, type NotificationWorker } from './sw-client.ts'

const ACK_ENDPOINT = '/dnotify/ack'
/** How long the desktop page lane steps aside after a failed show. */
const PAGE_LANE_RETRY_MS = 60_000
const ACK_TIMEOUT_MS = 1_500

function postAck(report: AckReport): void {
  void fetch(ACK_ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [CLIENT_HEADER]: CLIENT_HEADER_VALUE,
    },
    credentials: 'same-origin',
    cache: 'no-store',
    body: JSON.stringify(report),
    signal: AbortSignal.timeout(ACK_TIMEOUT_MS),
  }).catch(() => undefined)
}

function resultOf(outcome: NavigateOutcome): AckResult {
  if (outcome.ok) return 'navigated'
  return outcome.reason === 'not-ready' ? 'not-ready' : 'open-failed'
}

/**
 * Load the browser half. Called by the shell's client module loader; the same
 * function is registered by `register.ts`. `ui.react` is the shell's React
 * module, passed only by the real loader so tests never need a renderer.
 */
export function apply(rawCtx: unknown, ui?: { readonly react: unknown }): void {
  const ctx = asClientContext(rawCtx)
  const runtime = detectRuntime(location)
  const pageId = makePageId()
  const sessions = serviceOf<SessionsLike>(ctx, 'sessions')
  const navigation = createNavigationQueue(ctx)

  const firefoxWindows = runtime === 'web' && isFirefoxOnWindows()
  let refreshPresence: () => void = () => undefined
  const receiver = createReceiver(window, () => refreshPresence())
  const browserPreferences = createBrowserPreferences(window)
  const sounds = createNotificationSounds(browserPreferences.get)
  const pipeline = createPagePipeline()
  let pageLaneTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  const dispatch: typeof navigation.dispatch = (target, onOutcome) => {
    const finish = pipeline.beginNavigation()
    navigation.dispatch(target, (outcome) => {
      if (!disposed) finish(outcome.ok)
      onOutcome?.(outcome)
    })
  }
  /** Connections this page has held; the first one is the load-time report. */
  let helloCount = 0
  const tracker = createSessionTracker({
    sessions,
    onChange: () => refreshPresence(),
  })

  // Set once the stream exists: a report response can ask for a rebuild.
  let requestReconnect: () => void = () => undefined

  const presence: Presence = createPresence({
    pageId,
    runtime,
    document,
    window,
    location,
    getSessionId: () => tracker.current(),
    getReceiverId: receiver.current,
    ...(runtime === 'web' ? { getPermission: readPermissionState } : {}),
    getBrowserReady: () => pipeline.get().browserReady,
    getBrowserEnabled: () => browserPreferences.get().browserEnabled,
    getFocusGateEnabled: () => browserPreferences.get().focusGateEnabled,
    // The host's default profile is not proof of this browser's click path.
    getClickReady: () => !firefoxWindows,
    // A page that already streamed is not a fresh visitor after a host
    // restart; the bit lets the report ask for a rebuild.
    getResume: () => helloCount > 0,
    // The beat keeps the delivery window open on the web host and carries
    // input for the silence decision in both runtimes.
    send: (report, keepalive) => {
      if (!keepalive) pipeline.sent(report)
      void postPageReport(report, { keepalive }).then((result) => {
        if (disposed || keepalive) return
        if (pipeline.receive(report.seq, result)) requestReconnect()
        // Hello re-announces presence. A pre-handshake or disconnected report
        // cannot authorize an Electron prompt for an unusable stream.
        if (
          result.status === 'accepted' &&
          !result.reconnect &&
          !result.hostBrowserDisabled &&
          report.seq === presence.seq &&
          pipeline.get().connection === 'online'
        )
          prepareDesktopPermission()
      })
    },
  })
  refreshPresence = presence.refresh
  let desktopPermissionRequested = false
  const prepareDesktopPermission = (): void => {
    if (
      runtime !== 'desktop' ||
      desktopPermissionRequested ||
      !browserPreferences.get().browserEnabled ||
      readPermissionState() !== 'default'
    ) {
      return
    }
    // Electron can grant this without a gesture. Run once at load or first opt-in.
    desktopPermissionRequested = true
    void requestNotificationPermission().then(presence.refresh, presence.refresh)
  }
  let previous = browserPreferences.get()
  const stopPreferenceReporting = browserPreferences.subscribe((next) => {
    const enabledChanged = next.browserEnabled !== previous.browserEnabled
    const gateChanged = next.focusGateEnabled !== previous.focusGateEnabled
    if (enabledChanged || next.sound !== previous.sound) sounds.reset()
    previous = next
    if (enabledChanged || gateChanged) presence.refresh()
  })

  const retirePageLane = (reason: PageNotificationFailure): void => {
    // A surface that cannot construct a notification would swallow every
    // delivery without a trace. Once the web worker fallback is unavailable
    // too (or on desktop, which has no worker), step aside for one retry
    // window. A later event can choose a usable receiver, but this failed
    // delivery is never transferred to the host's native backend.
    if (disposed || !pageLaneUnavailable(reason) || !pipeline.get().browserReady) return
    pipeline.setBrowserReady(false)
    refreshPresence()
    if (pageLaneTimer !== null) clearTimeout(pageLaneTimer)
    pageLaneTimer = setTimeout(() => {
      pageLaneTimer = null
      pipeline.setBrowserReady(true)
      refreshPresence()
    }, PAGE_LANE_RETRY_MS)
  }

  const pageNotifier: PageNotifier = createPageNotifier({
    sound: sounds.notification,
    ...(runtime === 'web'
      ? {
          permission: () => {
            const state = readPermissionState()
            return state === 'insecure' ? 'unsupported' : state
          },
        }
      : {}),
    focus: () => {
      // Electron hides the window on close; a renderer focus call cannot show
      // it. Ask the host for the shell's own raise entrance before restoring
      // the browser-level focus.
      raiseDesktopWindow()
      // Firefox restores the window on the first call more reliably when the
      // notification surface is already closing; the second call asserts the
      // focus after that animation. Both are single-shot, not polling.
      window.focus()
      window.setTimeout(() => {
        window.focus()
      }, 120)
    },
    onActivate: (delivery, clickId) => {
      dispatch(delivery.target, (outcome) => {
        postAck({
          clickId,
          deliveryId: delivery.deliveryId,
          entry: 'browser-page',
          result: resultOf(outcome),
          detail: outcome.ok ? delivery.target.kind : outcome.reason,
          targetKind: delivery.target.kind,
        })
      })
    },
  })

  const closePageNotifications = (): void => {
    sounds.reset()
    pageNotifier.closeAll()
  }
  window.addEventListener('pagehide', closePageNotifications)

  // The desktop shell renders the same plugin page, so the configuration form
  // and the startup report are not web-only. Only the browser permission
  // prompt is: Electron grants page notifications without asking the page.
  if (ui !== undefined) {
    registerSettingsUi(ctx, {
      react: ui.react as ReactLike,
      browserPreferences,
      previewSound: sounds.preview,
      pipeline,
    })
  }
  if (runtime === 'web') {
    installPermissionPrompt(ctx, { browserPreferences })
  }

  const stopPermissionReporting =
    runtime === 'web' ? watchPermission(presence.refresh) : () => undefined

  const worker =
    runtime === 'web' && window.isSecureContext !== false && 'serviceWorker' in navigator
      ? createNotificationWorker({
          sound: sounds.notification,
          container: navigator.serviceWorker,
          origin: location.origin,
          onlineTarget: window,
          onNavigate: ({ message, target }) => {
            dispatch(target, (outcome) => {
              postAck({
                clickId: message.clickId,
                deliveryId: message.deliveryId,
                entry: 'browser-sw',
                result: resultOf(outcome),
                detail: outcome.ok ? target.kind : outcome.reason,
                targetKind: target.kind,
              })
            })
          },
        })
      : null

  const stream = createEventStream({
    pageId,
    getReportSeq: () => presence.seq,
    document,
    window,
    onChatGptCheck: (check, signal) => {
      void confirmChatGptRelogin(check, pageId, signal)
    },
    onState: (state) => {
      if (state === 'closed') pipeline.close(presence.seq)
    },
    onHello: (hello) => {
      pipeline.hello(presence.seq)
      // Re-announce after a reconnect: a delivery decision must not depend on
      // a report that only happened before the connection dropped.
      if (helloCount === 0) presence.reportNow()
      else presence.refresh()
      helloCount += 1
      void reportStartup(hello)
    },
    onPing: () => {
      // The host's keepalive is the only clock this page needs: it answers
      // with a presence beat at most once per interval while the stream is
      // readable, and a frozen page answers nothing at all.
      presence.pulse()
    },
    onBye: (reason) => {
      if (reason !== 'shutdown') return
      // The host is unloading the plugin: dismiss what this page still shows
      // and what the worker posted, so nothing stale survives the restart.
      closePageNotifications()
      void worker?.closeNotifications()
    },
    onDelivery: (delivery: Delivery) => {
      void presentDelivery(
        runtime,
        delivery,
        pageNotifier,
        retirePageLane,
        worker,
        () => browserPreferences.get().browserEnabled,
      )
    },
    onNavigate: (command) => {
      // The host already raised the window. Do not launch a second helper.
      if (runtime === 'desktop' && !disposed) dispatch(command.target)
    },
  })
  requestReconnect = () => {
    stream.reconnect()
  }

  // A link opened by the OS carries its target in the fragment; consume it
  // once and remove only this plugin's key so a reload does not navigate again.
  const initialTarget = readDeepLink(location.hash)
  if (initialTarget !== null) {
    const nextHash = withoutDeepLink(location.hash)
    try {
      history.replaceState(null, '', `${location.pathname}${location.search}${nextHash}`)
    } catch {
      // A sandboxed page may refuse history writes; navigating still works.
    }
    if (initialTarget.kind !== 'url') dispatch(initialTarget)
  }

  stream.start()
  presence.reportNow()

  ctx.effect(
    () => () => {
      disposed = true
      navigation.dispose()
      presence.dispose()
      receiver.dispose()
      stopPreferenceReporting()
      sounds.dispose()
      browserPreferences.dispose()
      stream.dispose()
      tracker.dispose()
      worker?.dispose()
      window.removeEventListener('pagehide', closePageNotifications)
      stopPermissionReporting()
      if (pageLaneTimer !== null) clearTimeout(pageLaneTimer)
      pageNotifier.closeAll()
    },
    'dsh-desktop-notify: browser half',
  )
}

export async function presentDelivery(
  runtime: Runtime,
  delivery: Delivery,
  pageNotifier: PageNotifier,
  onUnavailable: (reason: PageNotificationFailure) => void,
  worker: Pick<NotificationWorker, 'show'> | null = null,
  enabled: () => boolean = () => true,
): Promise<void> {
  // A newer local opt-out wins even if the host queued the delivery earlier.
  if (!enabled()) return
  // Electron keeps page clicks in the renderer. Only Web can fall back to a
  // service worker; native desktop actions arrive separately as navigation.
  const pageResult = pageNotifier.show(delivery)
  if (pageResult.shown) return
  const result =
    runtime === 'web' && pageResult.reason === 'show-failed' && worker !== null
      ? await worker.show(delivery, enabled)
      : pageResult
  if (!result.shown && result.reason !== 'cancelled' && enabled()) onUnavailable(result.reason)
}
