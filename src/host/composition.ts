// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The dependency-injection root.
 *
 * Every concrete service is constructed here and passed by interface; other
 * modules never build their own registry, hub, secret, or limiter. The
 * returned object is what a later milestone (notifier, activator) extends,
 * and `dispose()` is the only shutdown path.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import type { NotifyApi } from '../shared/api.ts'
import {
  type NativePipelineState,
  type PagePipelineDiagnostics,
  ROUTES,
  type Runtime,
  type SelfCheckSnapshot,
  type StatusSnapshot,
} from '../shared/contract.ts'
import { PLUGIN_VERSION } from '../shared/version.ts'
import { type Activator, createActivator } from './activator.ts'
import { localDeployment, resolveBrowserOrigin } from './advertised-origin.ts'
import { createNotifyApi } from './api.ts'
import { createChatGptRelogin } from './chatgpt-relogin.ts'
import { isSupportedDshVersion } from './compat.ts'
import { type PluginConfig, readKindSetting } from './config.ts'
import { consumedLogPath } from './consumed-store.ts'
import { currentRuntime, runtimeFromProfile } from './desktop.ts'
import { createDesktopActions, createDesktopWake } from './desktop-actions.ts'
import { DesktopInbox } from './desktop-inbox.ts'
import type { HostContext, LoggerLike } from './dsh.ts'
import { buildDeepLink, type DeepLink } from './entry-url.ts'
import { createFirefoxPrefManager } from './firefox-pref.ts'
import { IssuedDeliveries } from './issued-deliveries.ts'
import { createLauncher } from './launcher.ts'
import { ClickLedger, type ClickRecord } from './ledger.ts'
import { HostLifecycle } from './lifecycle.ts'
import { createSafeLogger } from './logger.ts'
import { startMcpNotices } from './mcp-notices.ts'
import { Metrics } from './metrics.ts'
import type { NotificationBackend } from './native/backend.ts'
import { selectBackend } from './native/select.ts'
import { createNativeActivation } from './native-activation.ts'
import { createNativeReadiness, desktopClick } from './native-readiness.ts'
import { createNotifier, type Notifier } from './notifier.ts'
import { PageRegistry } from './page-registry.ts'
import {
  notificationIconPath,
  packageRootFrom,
  raiseWindowScriptPath,
  serviceWorkerPath,
} from './paths.ts'
import { startRalphNotices } from './ralph-notices.ts'
import { createRateLimiter } from './rate-limit.ts'
import { createAckHandler } from './routes/ack.ts'
import { createActivateHandler } from './routes/activate.ts'
import { createChatGptReloginReportHandler } from './routes/chatgpt-relogin-report.ts'
import { createClickHandler } from './routes/click.ts'
import { createEventsHandler } from './routes/events.ts'
import { createFirefoxPrefHandler } from './routes/firefox-pref.ts'
import { type RouteHandlers, registerRoutes } from './routes/index.ts'
import { createPageReportHandler } from './routes/pages.ts'
import { createRaiseHandler } from './routes/raise.ts'
import { createStartupReportHandler } from './routes/startup-report.ts'
import { createStatusHandler } from './routes/status.ts'
import { createSwHandler } from './routes/sw.ts'
import { createUninstallWindowsHandler } from './routes/uninstall.ts'
import { buildSelfCheck } from './self-check.ts'
import { createSessionNoticeSender, startSessions } from './sessions.ts'
import { SseHub } from './sse-channel.ts'
import { createStartupReporter } from './startup.ts'
import { createStartupHistory } from './startup-history.ts'
import { createSwAssetLoader } from './sw-asset.ts'
import { startTimelineNotices } from './timeline-notices.ts'
import { createTokenService, loadOrCreateSecret, type TokenService, tokenKeyPath } from './token.ts'
import { createWindowRaiser } from './window-raise.ts'

/** The wired plugin. */
export interface Composition {
  readonly lifecycle: HostLifecycle
  readonly config: PluginConfig
  readonly token: TokenService
  readonly registry: PageRegistry
  readonly hub: SseHub
  readonly metrics: Metrics
  readonly activator: Activator
  readonly notifier: Notifier
  readonly api: NotifyApi
  selfCheck(): SelfCheckSnapshot
  /** Await the one startup read the self-check needs, then report. */
  selfCheckReady(): Promise<SelfCheckSnapshot>
  dispose(): Promise<void>
}

/** Read the harness home, preferring the service the host provides. */
function resolveHome(ctx: HostContext): string {
  const provider = ctx.get('dshHomePath')
  if (typeof provider === 'function') {
    const value: unknown = provider()
    if (typeof value === 'string' && value.length > 0) return value
  }
  const fromEnvironment = process.env.DSH_HOME
  if (fromEnvironment !== undefined && fromEnvironment.trim() !== '') return fromEnvironment
  return join(homedir(), '.dsh')
}

/** DSH's own version, when the host exposes it; `unknown` rather than a guess. */
function resolveDshVersion(ctx: HostContext, profile: unknown): string {
  const provided = ctx.get('dshVersion')
  if (typeof provided === 'string' && provided.length > 0) return provided
  if (typeof profile === 'object' && profile !== null && 'runtimeVersion' in profile) {
    const version = profile.runtimeVersion
    if (typeof version === 'string' && version.trim() !== '') return version
  }
  const fromEnvironment = process.env.DSH_VERSION
  return fromEnvironment !== undefined && fromEnvironment.trim() !== ''
    ? fromEnvironment
    : 'unknown'
}

/**
 * A token service whose audience resolves on first use: the webserver origin
 * is unavailable until the listener binds, while route registration is sync.
 */
function lazyTokenService(
  secret: Uint8Array,
  origin: () => string,
  consumedPath: string | undefined,
): TokenService {
  let inner: TokenService | undefined
  const current = (): TokenService => {
    inner ??= createTokenService({
      secret,
      audience: origin(),
      ...(consumedPath === undefined ? {} : { consumedPath }),
    })
    return inner
  }
  return {
    get audience() {
      return current().audience
    },
    issue(target, nowMs, purpose) {
      return current().issue(target, nowMs, purpose)
    },
    verify(raw, nowMs, purpose) {
      return current().verify(raw, nowMs, purpose)
    },
    consume(raw, nowMs, purpose) {
      return current().consume(raw, nowMs, purpose)
    },
    release(jti: string) {
      current().release(jti)
    },
  }
}

/** Build the plugin's object graph around one host context. */
export async function compose(ctx: HostContext, config: PluginConfig): Promise<Composition> {
  const logger = createSafeLogger(ctx.logger, { debug: () => config.debug })
  const lifecycle = new HostLifecycle(logger)
  // Register the shutdown hook before the first asynchronous startup read.
  ctx.effect(() => () => lifecycle.dispose(), 'dsh-desktop-notify: composition')
  try {
    return await assemble(lifecycle.bind(ctx), config, lifecycle, logger)
  } catch (error) {
    await lifecycle.dispose()
    throw error
  }
}

async function assemble(
  ctx: HostContext,
  config: PluginConfig,
  lifecycle: HostLifecycle,
  logger: LoggerLike,
): Promise<Composition> {
  const now = Date.now
  const startedAtMs = now()
  const root = packageRootFrom(import.meta.url)
  const profile = ctx.get('profileContext')
  const dshVersion = resolveDshVersion(ctx, profile)
  if (dshVersion !== 'unknown' && !isSupportedDshVersion(dshVersion)) {
    logger.error({ failed: ['dsh-version'] }, 'selfcheck.fatal')
    throw new Error('dsh-desktop-notify: startup self-check failed: dsh-version')
  }
  const home = resolveHome(ctx)
  const stateDir = join(home, 'state', 'dsh-desktop-notify')
  const swLoader = createSwAssetLoader(serviceWorkerPath(root))
  let swAssetAvailable = false
  const swAssetReady = swLoader().then(
    (asset) => {
      swAssetAvailable = asset !== null
      return asset !== null
    },
    () => false,
  )

  const secretResult = await loadOrCreateSecret(tokenKeyPath(home))
  if (lifecycle.stopped) throw new Error('dsh-desktop-notify: mount stopped')
  const ledger = new ClickLedger({
    path: join(stateDir, 'clicks.jsonl'),
    persist: !secretResult.degraded,
  })
  lifecycle.onDrain(() => ledger.flush())
  // A degraded key lives only in memory, so every token from before this
  // process already fails after a restart; a memory-only journal is then
  // equivalent. With a durable key the reservations must be durable too.
  const token = lazyTokenService(
    secretResult.secret,
    () => ctx.webServer.getOrigin(),
    secretResult.degraded ? undefined : consumedLogPath(home),
  )
  const registry = new PageRegistry({
    now,
    getDefaultFocusGateEnabled: () => config.defaultFocusGateEnabled,
  })
  const hub = new SseHub({ now })
  lifecycle.onStop(() => hub.closeAll('shutdown'))
  const metrics = new Metrics()
  const browserOrigin = (): string =>
    resolveBrowserOrigin(
      (name) => ctx.get(name),
      () => ctx.webServer.getOrigin(),
    )
  const localAccess = () =>
    !registry.remoteObserved &&
    localDeployment(
      () => ctx.webServer.getOrigin(),
      browserOrigin,
      () => ctx.get('connection'),
    )
  const nativeFallbackBlocked = () => localAccess() !== true
  const deepLink: DeepLink = (target) => buildDeepLink(browserOrigin(), target)
  const profileRuntime = runtimeFromProfile(profile)
  const history =
    profileRuntime !== 'desktop'
      ? createStartupHistory(secretResult.degraded ? undefined : stateDir)
      : undefined
  if (history) lifecycle.onDrain(history.flush)
  const runtime = (): Runtime => profileRuntime ?? currentRuntime(registry)
  const launchScope = new AbortController()
  lifecycle.onStop(() => launchScope.abort())
  const launcher = createLauncher({ signal: launchScope.signal })
  const windowRaiser = createWindowRaiser({
    platform: process.platform,
    launcher: createLauncher({ signal: launchScope.signal, timeoutMs: 2_000 }),
    signal: launchScope.signal,
    scriptPath: raiseWindowScriptPath(root),
  })

  const wake = createDesktopWake(() => registry.hasAttachedDesktopPage())
  const actions = createDesktopActions(token)
  lifecycle.onStop(wake.dispose)
  lifecycle.onStop(actions.clear)
  const nativeActionBlocked = () => {
    if (lifecycle.stopped || !config.native || nativeFallbackBlocked()) return true
    // A listener change invalidates earlier OS actions even if both addresses
    // are loopback. The signer retains the audience from its first use.
    try {
      return ctx.webServer.getOrigin() !== token.audience
    } catch {
      return true
    }
  }
  const activator = createActivator({
    raiseWindow: (eligible) => {
      if (eligible()) inbox?.cancelPending()
      return windowRaiser.raise(eligible)
    },
    waitForDesktop: wake.wait,
    isInactive: nativeActionBlocked,
    registry,
    hub,
    deepLink,
    launcher,
    now,
    log: logger,
    runtime,
  })

  let ledgerWarnedAt = Number.NEGATIVE_INFINITY
  const recordClick = (row: ClickRecord): void => {
    metrics.increment('clicks')
    void ledger.record(row).then((written) => {
      const timestamp = now()
      if (written || timestamp - ledgerWarnedAt < 60_000) return
      ledgerWarnedAt = timestamp
      logger.warn({ dropped: ledger.dropped }, 'click.ledger-dropped')
    })
  }
  const nativeActivation = createNativeActivation({
    token,
    runtime,
    activator,
    log: logger,
    recordClick,
  })
  // Select the backend even when `native` starts false: the setting is live, so
  // enabling it later must not require a remount. The notifier still checks the
  // current value before showing anything.
  // selectBackend owns platform detection. Only its Windows toast backend
  // can register this identity or open the inbox below.
  const desktopConfig =
    !secretResult.degraded && profileRuntime === 'desktop'
      ? {
          executable: join(root, 'lib', 'desktop-activator.exe'),
          directory: join(stateDir, 'desktop-clicks'),
          icon: notificationIconPath(root),
        }
      : undefined
  const backend: NotificationBackend | null = selectBackend({
    ...(desktopConfig ? { desktop: desktopConfig } : {}),
    profile: profileRuntime,
    activationOrigin: () => ctx.webServer.getOrigin(),
    onActivate: (url) =>
      nativeActionBlocked()
        ? false
        : nativeActivation(url).catch((error: unknown) => {
            logger.warn(
              { error: error instanceof Error ? error.name : 'unknown' },
              'native.activation-failed',
            )
            // An unexpected rejection leaves the activation state unknown. Keep the
            // mapping so a later click can retry under the token journal instead of
            // silently losing a still-visible notification.
            return true
          }),
    onError: (reason) => {
      logger.warn({ reason }, 'native.error')
    },
  })
  if (backend !== null) {
    lifecycle.onDrain(() => backend.dispose())
    lifecycle.onDrain(async () => {
      if ((await backend.clearHistory?.()) === false)
        logger.debug({}, 'native.history-clear-failed')
    })
  }
  const nativeReadiness = createNativeReadiness(backend)
  // Reports read the last observation; only delivery requests a probe.
  const nativeState = (access: PagePipelineDiagnostics['access']): NativePipelineState => {
    if (access === 'remote' || nativeFallbackBlocked()) return 'blocked'
    return nativeReadiness.snapshot().state
  }
  const issuedDeliveries = new IssuedDeliveries()
  let desktopEnabled = true
  const desktopAccess = () =>
    desktopEnabled &&
    !lifecycle.stopped &&
    config.native &&
    runtime() === 'desktop' &&
    localAccess()
  const allowed = () => desktopAccess() === true
  const inbox =
    desktopConfig && backend?.kind === 'win32-toast' && backend.prepareDesktop
      ? new DesktopInbox({
          directory: desktopConfig.directory,
          secret: secretResult.secret,
          now,
          registry,
          deepLink,
          allowed: desktopAccess,
          record: recordClick,
          send: (page, command) => hub.sendNavigate(page, command),
          // The native grant is independent of the browser-only /raise route.
          onFirstDispatch: () => {
            activator.cancelPending()
            void windowRaiser.raise(allowed).catch(() => logger.warn({}, 'desktop.raise-failed'))
          },
          warn: (reason) => logger.warn({ reason }, 'desktop.click-unavailable'),
        })
      : undefined
  if (inbox) {
    try {
      await inbox.start()
    } catch {
      desktopEnabled = false
      await inbox.dispose()
      logger.warn({ reason: 'storage-unavailable' }, 'desktop.click-unavailable')
    }
    if (lifecycle.stopped) {
      await inbox.dispose()
      throw new Error('dsh-desktop-notify: mount stopped')
    }
    lifecycle.onDrain(() => inbox.dispose())
  }
  const desktopPageReady = () => {
    if (!inbox || !desktopEnabled || !registry.hasAttachedDesktopPage()) return
    inbox.wake()
    if (allowed())
      void backend
        ?.prepareDesktop?.()
        .catch(() => logger.warn({ reason: 'registration-failed' }, 'desktop.click-unavailable'))
  }
  const notifier = createNotifier({
    ...(inbox && desktopEnabled
      ? {
          desktop: {
            issue: async (target) =>
              allowed() && (await backend?.prepareDesktop?.()) && allowed()
                ? inbox.issue(target)
                : null,
            discard: (ticket) => inbox.discard(ticket),
          },
        }
      : {}),
    desktopActions: actions,
    isDisposed: () => lifecycle.stopped,
    registry,
    hub,
    token,
    deepLink,
    metrics,
    native: { ...nativeReadiness, backend, fallbackBlocked: nativeFallbackBlocked },
    config,
    now,
    log: logger,
    runtime,
    origin: () => ctx.webServer.getOrigin(),
    iconPath: notificationIconPath(root),
    onBrowserDelivered: (deliveryId, recipient) => {
      issuedDeliveries.add(deliveryId, recipient)
    },
  })
  const api = createNotifyApi({ config, notifier, now })
  lifecycle.onStop(() => api.close())
  const chatGptRelogin = createChatGptRelogin({
    enabled: () => config.activeIntegrations,
    request: (check) => hub.requestChatGptCheck(check),
    notifier,
    logger,
    now,
  })
  lifecycle.onStop(() => chatGptRelogin.dispose())
  const browserPageReady = () => registry.bestPage() !== undefined
  const mcpPageReported = startMcpNotices(ctx, {
    enabled: () => config.activeIntegrations,
    waitingForPage: () => config.browser && !browserPageReady(),
    notifier,
    logger,
  })
  const startupReporter = createStartupReporter({
    ctx,
    notifier,
    logger,
    browserEnabled: () => config.browser,
    browserPageReady,
    ...(history
      ? {
          pageTiming: history,
          learnablePage: () => runtime() === 'web' && registry.bestPage()?.access === 'local',
        }
      : {}),
    integrationsEnabled: () =>
      config.activeIntegrations && readKindSetting(config, 'startup').enabled,
    hasPage: () => registry.deliveryPages().some((page) => page.streams > 0),
  })

  lifecycle.onStop(() => startupReporter.dispose())
  const reportLimiter = createRateLimiter({ windowMs: 60_000, limit: 120 })
  const ackLimiter = createRateLimiter({ windowMs: 60_000, limit: 120 })
  const clickLimiter = createRateLimiter({ windowMs: 60_000, limit: 30 })
  const activateLimiter = createRateLimiter({ windowMs: 60_000, limit: 30 })
  const firefoxLimiter = createRateLimiter({ windowMs: 60_000, limit: 12 })
  const raiseLimiter = createRateLimiter({ windowMs: 60_000, limit: 30 })
  const snapshot = (): StatusSnapshot => {
    const pages = registry.snapshot()
    const native = nativeReadiness.snapshot()
    return {
      version: PLUGIN_VERSION,
      dsh: dshVersion,
      runtime: runtime(),
      startedAtMs,
      pages: pages.map((page) => ({
        pageId: page.pageId,
        focused: page.focused,
        sessionId: page.sessionId,
        streams: page.streams,
        seq: page.seq,
        lastSeenAgeMs: Math.max(0, now() - page.lastSeenMs),
        access: page.access,
        permission: page.permission,
        browserReady: page.browserReady,
        browserEnabled: page.browserEnabled,
        focusGateEnabled: page.focusGateEnabled,
        clickReady: page.clickReady,
      })),
      nativeFallbackBlocked: nativeFallbackBlocked(),
      ...(windowRaiser.last === undefined ? {} : { lastWindowRaise: windowRaiser.last }),
      native: {
        backend: backend?.kind ?? 'none',
        available: native.state === 'ready',
        click: backend?.clickStatus?.() ?? 'unsupported',
        reason: native.reason,
        ...(backend?.describe?.() ?? {}),
      },
      counters: metrics.snapshot(),
      sseDropped: hub.dropped,
      selfCheck: selfCheckFacts(),
      entryUrl: false,
      recentClicks: ledger.recent(),
      ledgerDropped: ledger.dropped,
    }
  }

  const handlers: Required<RouteHandlers> = {
    status: createStatusHandler(snapshot),
    'firefox-pref': createFirefoxPrefHandler({
      manager: createFirefoxPrefManager(),
      origin: browserOrigin,
      limiter: firefoxLimiter,
      now,
    }),
    'startup-report': createStartupReportHandler(startupReporter),
    'chatgpt-relogin-report': createChatGptReloginReportHandler(chatGptRelogin),
    raise: createRaiseHandler({
      enabled: () => config.browser,
      raiseWindow: (eligible) => {
        // A local renderer click already chose its own target. It may share
        // the OS restore with a native click but must not inherit its target.
        if (eligible()) {
          activator.cancelPending()
          inbox?.cancelPending()
        }
        return windowRaiser.raise(eligible)
      },
      runtime,
      limiter: raiseLimiter,
      now,
    }),
    'uninstall-windows': createUninstallWindowsHandler({
      unregister: async () => {
        desktopEnabled = false
        actions.clear()
        const legacy = await backend?.unregister?.()
        if (!inbox) return legacy === true
        const desktop = await backend?.unregisterDesktop?.()
        try {
          await inbox.clear()
          return legacy === true && desktop === true
        } catch {
          logger.warn({ reason: 'cleanup-failed' }, 'desktop.click-unavailable')
          return false
        }
      },
    }),
    sw: createSwHandler(swLoader, logger),
    events: createEventsHandler(registry, hub, {
      onAttached: () => {
        desktopPageReady()
        wake.changed()
        startupReporter.pageAttached()
        mcpPageReported()
      },
      wantsMarketReport: () => startupReporter.wantsMarketReport(),
    }),
    'pages-report': createPageReportHandler({
      registry,
      limiter: reportLimiter,
      now,
      logger,
      nativeState,
      hostBrowserEnabled: () => config.browser,
      desktopClick: () =>
        runtime() === 'desktop' && config.native ? desktopClick(backend) : undefined,
      onAttachedReport: () => {
        desktopPageReady()
        wake.changed()
        startupReporter.pageReported()
        mcpPageReported()
      },
    }),
    click: createClickHandler({
      blocked: nativeActionBlocked,
      token,
      deepLink,
      limiter: clickLimiter,
      runtime,
      now,
      recordClick,
    }),
    activate: createActivateHandler({
      blocked: nativeActionBlocked,
      lookupAction: actions.lookup,
      token,
      activator,
      limiter: activateLimiter,
      runtime,
      now,
      recordClick,
    }),
    ack: createAckHandler({
      limiter: ackLimiter,
      now,
      logger,
      issued: issuedDeliveries,
      onAck: recordClick,
      ...(inbox ? { onDesktopAck: (ack) => inbox.ack(ack) } : {}),
    }),
  }

  function selfCheckFacts(): SelfCheckSnapshot {
    let entryReady = false
    try {
      entryReady = deepLink({ kind: 'none' }).length > 0
    } catch {
      // The listener may not have bound yet.
    }
    return buildSelfCheck({
      version: PLUGIN_VERSION,
      dshVersion,
      tokenDegraded: secretResult.degraded,
      routeCount: Object.keys(handlers).length,
      expectedRoutes: ROUTES.length - 1,
      swAsset: swAssetAvailable,
      nativeBackend: backend?.kind ?? 'none',
      nativeAvailable: nativeReadiness.snapshot().state === 'ready',
      nativeSetting: backend?.describe?.().setting ?? null,
      entryReady,
    })
  }
  registerRoutes(ctx, {
    handlers,
    logger,
    origin: browserOrigin,
  })
  const sendSessionNotice = createSessionNoticeSender(ctx, notifier, logger)
  const isRalphChild = startRalphNotices(ctx, sendSessionNotice)
  startTimelineNotices(ctx, sendSessionNotice)
  startSessions(ctx, notifier, logger, now, isRalphChild)
  chatGptRelogin.start(ctx)
  startupReporter.start()

  return {
    lifecycle,
    config,
    token,
    registry,
    hub,
    metrics,
    activator,
    notifier,
    api,
    selfCheck: selfCheckFacts,
    selfCheckReady: async () => {
      await swAssetReady
      return selfCheckFacts()
    },
    dispose: () => lifecycle.dispose(),
  }
}
