// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The browser half of the plugin.
 *
 * A page owns one presence reporter and delivery stream. The dedicated web
 * worker displays mobile notifications and handles desktop browser failures.
 */

import type { AckResult, Delivery, Runtime } from '../shared/contract.ts'
import { makePageId } from '../shared/ids.ts'
import { createBrowserPreferences } from './browser-preferences.ts'
import { confirmChatGptRelogin } from './chatgpt-relogin.ts'
import { readDeepLink, withoutDeepLink } from './deeplink.ts'
import { registerDesktopFeedback } from './desktop-feedback.ts'
import { createDesktopNavigation } from './desktop-navigation.ts'
import { asClientContext, type SessionsLike, serviceOf } from './dsh-ctx.ts'
import { createEventStream } from './event-stream.ts'
import { isFirefoxOnWindows } from './firefox-pref.ts'
import { createNativeJumpClient, jumpBrowser } from './native-jump.ts'
import type { NavigateOutcome } from './navigate.ts'
import { createNavigationQueue } from './navigation-queue.ts'
import { createNotificationSounds } from './notification-sound.ts'
import { notificationPermission } from './notify.ts'
import {
  createPageNotifier,
  type PageNotificationFailure,
  type PageNotifier,
  pageLaneUnavailable,
} from './page-notify.ts'
import { createPagePipeline } from './page-pipeline.ts'
import { installPermissionPrompt } from './permission-prompt.ts'
import {
  readPagePermission,
  readPermissionState,
  requestNotificationPermission,
  watchPermission,
} from './permission-state.ts'
import { createPresence, type Presence } from './presence.ts'
import { createClickFocus } from './raise.ts'
import { createReceiver } from './receiver.ts'
import { postAck, postPageReport } from './report.ts'
import { detectRuntime } from './runtime.ts'
import { createSessionTracker } from './session-tracker.ts'
import { type ReactLike, registerSettingsUi } from './settings-ui.ts'
import { createStartupReporter } from './startup.ts'
import { createNotificationWorker, type NotificationWorker } from './sw-client.ts'
import { mobilePlatform, workerContainer } from './web-notifications.ts'

/** How long the desktop page lane steps aside after a failed show. */
const PAGE_LANE_RETRY_MS = 60_000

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
  const sessions = () => serviceOf<SessionsLike>(ctx, 'sessions')
  const navigation = createNavigationQueue(ctx)

  const firefoxWindows = runtime === 'web' && isFirefoxOnWindows()
  let refreshPresence: () => void = () => undefined
  const browserPreferences = createBrowserPreferences(window)
  const pipeline = createPagePipeline()
  const localSound = () => pipeline.get().host?.access === 'local'
  const sounds = createNotificationSounds(browserPreferences.get, localSound)
  const stopSoundScope = pipeline.subscribe(() => {
    if (!localSound()) sounds.reset()
  })
  const workerOnly = runtime === 'web' && mobilePlatform() !== null
  let displayAvailable = !workerOnly
  pipeline.setBrowserReady(displayAvailable)
  let pageLaneTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  let accessEnded = false
  let away = false
  let browserWithdrawn = false
  const pageActive = () => !disposed && !accessEnded && !away
  const browserEnabled = () =>
    pageActive() && !browserWithdrawn && browserPreferences.allowsNotifications()
  const browserAllowed = () =>
    browserEnabled() &&
    (runtime === 'web' ? readPagePermission() : notificationPermission()) === 'granted'
  const dispatch: typeof navigation.dispatch = (target, onOutcome, allowed = pageActive) => {
    desktop?.cancel()
    const finish = pipeline.beginNavigation()
    navigation.dispatch(
      target,
      (outcome) => {
        if (!allowed()) return
        finish(outcome.ok)
        onOutcome?.(outcome)
      },
      allowed,
    )
  }
  const browser = runtime === 'web' && !workerOnly ? jumpBrowser() : undefined
  const nativeJump = browser && createNativeJumpClient(browser, pageActive, dispatch)
  const receiver = createReceiver(window, () => {
    nativeJump?.clear()
    refreshPresence()
  })
  /** Connections this page has held; the first one is the load-time report. */
  let helloCount = 0
  let activeStreamSeq: number | undefined
  const tracker = createSessionTracker({
    sessions: sessions(),
    onChange: () => refreshPresence(),
  })
  const stopTracking = ctx.on('internal/service', (name) => {
    if (name === 'sessions') tracker.bind(sessions())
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
    ...(runtime === 'web' ? { getPermission: readPagePermission } : {}),
    getBrowserReady: () => pipeline.get().browserReady,
    getBrowserEnabled: () => browserPreferences.get().browserEnabled,
    getFocusGateEnabled: () => browserPreferences.get().focusGateEnabled,
    // The host's default profile is not proof of this browser's click path.
    getClickReady: () => !firefoxWindows || pipeline.get().pageClickConfirmed === true,
    // A page that already streamed is not a fresh visitor after a host
    // restart; the bit lets the report ask for a rebuild.
    getResume: () => helloCount > 0,
    getStreamSeq: () => activeStreamSeq,
    // The beat keeps the delivery window open on the web host and carries
    // input for the silence decision in both runtimes.
    send: (report, keepalive) => {
      if (!keepalive) pipeline.sent(report)
      void postPageReport(report, { keepalive }).then((result) => {
        if (disposed || accessEnded || keepalive) return
        if (result.status === 'denied') {
          if (report.seq === presence.seq) endAccess(false)
          return
        }
        if (pipeline.receive(report.seq, result)) requestReconnect()
        if (result.status === 'accepted' && !result.reconnect && report.seq === presence.seq) {
          // A grant in flight during shutdown cannot restore worker clicks.
          // Wait for a report accepted after the next hello.
          if (browserWithdrawn && pipeline.get().connection !== 'online') return
          const wasWithdrawn = browserWithdrawn
          browserWithdrawn = result.hostBrowserDisabled === true
          if (browserWithdrawn && !wasWithdrawn) withdrawBrowser()
        }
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
      !browserEnabled() ||
      readPermissionState() !== 'default'
    ) {
      return
    }
    // Electron can grant this without a gesture. Run once at load or first opt-in.
    desktopPermissionRequested = true
    void requestNotificationPermission().then(presence.refresh, presence.refresh)
  }
  const updateReadiness = (): void => {
    const ready = displayAvailable && pageLaneTimer === null
    if (disposed || pipeline.get().browserReady === ready) return
    pipeline.setBrowserReady(ready)
    presence.refresh()
  }
  const retirePageLane = (reason: PageNotificationFailure): void => {
    // A surface that cannot construct a notification would swallow every
    // delivery without a trace. Once the web worker fallback is unavailable
    // too (or on desktop, which has no worker), step aside for one retry
    // window. A later event can choose a usable receiver, but this failed
    // delivery is never transferred to the host's native backend.
    if (disposed || !pageLaneUnavailable(reason) || !pipeline.get().browserReady) return
    pageLaneTimer = setTimeout(() => {
      pageLaneTimer = null
      updateReadiness()
    }, PAGE_LANE_RETRY_MS)
    updateReadiness()
  }

  const present = (delivery: Delivery, page: PageNotifier | null): void => {
    void presentDelivery(runtime, delivery, page, retirePageLane, worker, browserEnabled)
  }

  const clickFocus = createClickFocus(runtime)
  const feedback =
    runtime === 'desktop' && ui ? registerDesktopFeedback(ctx, ui.react as ReactLike) : undefined
  const desktop =
    runtime === 'desktop'
      ? createDesktopNavigation(
          ctx,
          (sessionId) => {
            navigation.cancelPending()
            feedback?.(null)
            clickFocus.handoff({ kind: 'session', sessionId })
          },
          (ack) => {
            if (activeStreamSeq !== undefined && pageActive())
              void postAck({ ...ack, pageId, streamSeq: activeStreamSeq })
          },
          feedback,
        )
      : undefined
  const dispatchBrowser = (
    entry: 'browser-page' | 'browser-sw',
    target: Delivery['target'],
    deliveryId: string,
    clickId: string,
  ): void => {
    dispatch(
      target,
      (outcome) => {
        // A worker handoff, startup link or external popup says nothing about
        // the active Firefox profile's page notification callback.
        if (
          firefoxWindows &&
          entry === 'browser-page' &&
          (target.kind === 'session' || target.kind === 'page') &&
          outcome.ok !== Boolean(pipeline.get().pageClickConfirmed)
        ) {
          pipeline.setPageClickConfirmed(outcome.ok)
          presence.refresh()
        }
        void postAck({
          clickId,
          deliveryId,
          entry,
          result: resultOf(outcome),
          detail: outcome.ok ? target.kind : outcome.reason,
          targetKind: target.kind,
        })
      },
      browserAllowed,
    )
  }
  const pageNotifier: PageNotifier = createPageNotifier({
    sound: sounds.notification,
    permission: () => {
      if (!browserEnabled()) return 'denied'
      const state = runtime === 'web' ? readPagePermission() : notificationPermission()
      return state === 'insecure' ? 'unsupported' : state
    },
    onShowError: (delivery) => {
      if (runtime === 'web') present(delivery, null)
      else retirePageLane('show-failed')
    },
    focus: clickFocus.page,
    onActivate: (delivery, clickId) => {
      worker?.cancelHandoff()
      dispatchBrowser('browser-page', delivery.target, delivery.deliveryId, clickId)
    },
  })

  const closePageNotifications = (): void => {
    pipeline.setPageClickConfirmed(false)
    navigation.recheck()
    clickFocus.cancel()
    sounds.reset()
    pageNotifier.closeAll()
  }
  const pageHide = (): void => {
    desktop?.cancel()
    away = true
    nativeJump?.clear()
    worker?.cancelHandoff()
    closePageNotifications()
  }
  const pageShow = (): void => {
    away = false
  }
  window.addEventListener('pagehide', pageHide)
  window.addEventListener('pageshow', pageShow)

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

  // In particular, a regular iOS tab can offer installation help but must not
  // advertise a worker or accept an in-flight notification.
  const permission = runtime === 'web' ? readPagePermission() : 'unsupported'
  const container =
    permission !== 'unsupported' && permission !== 'insecure' ? workerContainer() : undefined
  const worker = container
    ? createNotificationWorker({
        sound: sounds.notification,
        container,
        origin: location.origin,
        onlineTarget: window,
        readiness: () => {
          if (away) return 'unavailable'
          if (!browserAllowed()) return 'blocked'
          return stream.connected && pipeline.get().connection === 'online'
            ? 'ready'
            : 'unavailable'
        },
        onReadyChange: (ready) => {
          // A withdrawal during getRegistration() has no registration to sweep yet.
          if (ready && pageActive() && !browserAllowed()) void worker?.closeNotifications()
          if (!workerOnly) return
          displayAvailable = ready
          updateReadiness()
        },
        onNavigate: ({ message, target }) => {
          if (!browserAllowed()) return
          clickFocus.handoff(target)
          dispatchBrowser('browser-sw', target, message.deliveryId, message.clickId)
        },
      })
    : null

  const withdrawBrowser = (): void => {
    closePageNotifications()
    void worker?.closeNotifications()
  }
  let previous = browserPreferences.get()
  const stopPreferenceReporting = browserPreferences.subscribe((next) => {
    const enabledChanged = next.browserEnabled !== previous.browserEnabled
    const gateChanged = next.focusGateEnabled !== previous.focusGateEnabled
    if (enabledChanged || next.sound !== previous.sound) sounds.reset()
    if (enabledChanged && !next.browserEnabled) withdrawBrowser()
    previous = next
    if (enabledChanged || gateChanged) presence.refresh()
  })

  const stopPermissionReporting =
    runtime === 'web'
      ? watchPermission((state) => {
          if (state !== 'granted') withdrawBrowser()
          presence.refresh()
        })
      : () => undefined

  const startup = createStartupReporter()
  const stopReporting = (): void => {
    desktop?.dispose()
    nativeJump?.clear()
    startup.cancel()
    stream.dispose()
    presence.dispose()
    stopTracking()
    tracker.dispose()
    receiver.dispose()
    stopPermissionReporting()
    stopPreferenceReporting()
    if (pageLaneTimer !== null) clearTimeout(pageLaneTimer)
  }
  // Either endpoint can observe a logout first. A replacement page owns the
  // shared registration, so only a denial should sweep its notifications.
  const endAccess = (replaced: boolean): void => {
    if (disposed || accessEnded) return
    accessEnded = true
    stopReporting()
    pipeline.close(presence.seq)
    closePageNotifications()
    if (replaced) worker?.dispose()
    else if (worker) void worker.closeNotifications().finally(() => worker.dispose())
  }
  const stream = createEventStream({
    pageId,
    nativeJump,
    getReportSeq: () => presence.seq,
    document,
    window,
    onChatGptCheck: (check, signal) => {
      void confirmChatGptRelogin(check, pageId, signal)
    },
    onState: (state) => {
      if (state !== 'closed') return
      nativeJump?.clear()
      activeStreamSeq = undefined
      pipeline.close(presence.seq)
    },
    onHello: (hello) => {
      activeStreamSeq = hello.streamSeq
      pipeline.hello(presence.seq)
      // Re-announce after a reconnect: a delivery decision must not depend on
      // a report that only happened before the connection dropped.
      if (helloCount === 0) presence.reportNow()
      else presence.refresh()
      helloCount += 1
      void startup.report(hello)
    },
    onPing: () => {
      // The host's keepalive is the only clock this page needs: it answers
      // with a presence beat at most once per interval while the stream is
      // readable, and a frozen page answers nothing at all.
      presence.pulse()
    },
    onDenied: () => endAccess(false),
    onBye: (reason) => {
      if (reason === 'replaced') return endAccess(true)
      startup.cancel()
      browserWithdrawn = true
      pipeline.close(presence.seq)
      desktop?.cancel()
      navigation.cancelPending()
      withdrawBrowser()
    },
    onDelivery: (delivery: Delivery) => {
      present(delivery, workerOnly ? null : pageNotifier)
    },
    onNavigate: (command) => {
      if (runtime !== 'desktop' || !pageActive()) return
      if (command.deliveryId) {
        if (command.target.kind === 'session' && activeStreamSeq !== undefined)
          desktop?.dispatch(
            command.clickId,
            command.deliveryId,
            command.target.sessionId,
            command.atMs,
          )
        return
      }
      clickFocus.handoff(command.target)
      dispatch(command.target)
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
      history.replaceState(history.state, '', `${location.pathname}${location.search}${nextHash}`)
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
      if (!accessEnded) stopReporting()
      stopSoundScope()
      sounds.dispose()
      browserPreferences.dispose()
      worker?.dispose()
      clickFocus.dispose()
      window.removeEventListener('pagehide', pageHide)
      window.removeEventListener('pageshow', pageShow)
      pageNotifier.closeAll()
    },
    'dsh-desktop-notify: browser half',
  )
}

export async function presentDelivery(
  runtime: Runtime,
  delivery: Delivery,
  pageNotifier: PageNotifier | null,
  onUnavailable: (reason: PageNotificationFailure) => void,
  worker: Pick<NotificationWorker, 'show'> | null = null,
  enabled: () => boolean = () => true,
): Promise<void> {
  // A newer local opt-out wins even if the host queued the delivery earlier.
  if (!enabled()) return
  // A null page goes straight to the worker on mobile or after an early
  // browser error. Electron always keeps clicks in its renderer.
  const pageResult = pageNotifier?.show(delivery)
  if (pageResult?.shown) return
  const result =
    runtime === 'web' && worker !== null && (!pageResult || pageResult.reason === 'show-failed')
      ? await worker.show(delivery, enabled)
      : (pageResult ?? ({ shown: false, reason: 'unsupported' } as const))
  if (!result.shown && result.reason !== 'cancelled' && enabled()) onUnavailable(result.reason)
}
