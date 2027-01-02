// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * One startup brief per host process.
 *
 * The brief counts only profile-installed (user) bundles, not the shipped
 * profile layers. The optional upgrade count comes from dsh-market's public
 * update summary: the page fetches it with the user's cookie and reports the
 * number here, because the host has no browser session of its own.
 */

import { z } from 'zod'
import { buildNotification } from '../domain/notification.ts'
import type { HostContext, LoggerLike } from './dsh.ts'
import { mcpServers } from './mcp-manager.ts'
import type { Notifier } from './notifier.ts'
import { MAX_PAGE_WAIT_MS, MAX_SAMPLE_MS, type StartupTiming } from './startup-history.ts'

const STARTUP_FLAG = Symbol.for('dsh-desktop-notify.startup-brief.v1')
const MARKET_NAMES = new Set(['dshmarket', 'dsh-market'])

/** Counts shown in the brief. */
export interface StartupSummary {
  readonly loaded: number
  readonly abnormal: number
  readonly disabled: number
  readonly marketEnabled: boolean
}

/** The startup reporter the route and composition share. */
export interface StartupReporter {
  start(): void
  /** Whether a newly connected page should read the market. */
  wantsMarketReport(): boolean
  /** Null means the market check failed; omit the upgrade clause. */
  reportUpdatable(value: unknown): void
  /** A page opened its delivery stream; the market can now be read. */
  pageAttached(): void
  /** An attached page reported its notification capabilities. */
  pageReported(): void
  /** Cancel the pending update wait; a later timer must not notify. */
  dispose(): void
}

/** Construction seams for the reporter. */
export interface StartupReporterOptions {
  readonly ctx: HostContext
  readonly notifier: Notifier
  readonly logger: LoggerLike
  /** How long to wait for the first page. */
  readonly updateWaitMs?: number
  /** How long a page's market check may take once the page is attached. */
  readonly marketWaitMs?: number
  /** Quiet period after the loader settles. */
  readonly settleMs?: number
  /** Whether the browser lane is on; with it on, allow time for a usable page. */
  readonly browserEnabled?: () => boolean
  /** A live stream with a report confirming it can receive browser notifications. */
  readonly browserPageReady?: () => boolean
  /** Learn from the first usable local Web page, even if it arrived after fallback. */
  readonly pageTiming?: StartupTiming
  readonly learnablePage?: () => boolean
  /** Read live: active integrations are allowed and the brief is enabled. */
  readonly integrationsEnabled?: () => boolean
  /** Whether at least one page currently holds a stream. */
  readonly hasPage?: () => boolean
  /** Tests set false so one process can create multiple reporters. */
  readonly once?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function arrayOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

/** Count the loader entries a user-installed bundle contributes. */
export function summarizeUserPlugins(
  plugins: readonly unknown[],
  bundles: readonly unknown[],
): StartupSummary {
  const disabledBundles: Record<string, unknown>[] = []
  const entryIds = new Set<string>()
  const moduleNames = new Set<string>()
  let marketEnabled = false
  for (const bundle of bundles) {
    if (!isRecord(bundle) || bundle.installed !== true) continue
    const name = stringOf(bundle.name)
    if (name !== null && bundle.enabled === true && MARKET_NAMES.has(name)) marketEnabled = true
    if (bundle.availability !== 'profile') continue
    if (bundle.enabled === false) disabledBundles.push(bundle)
    if (name !== null) moduleNames.add(name)
    for (const row of arrayOf(bundle.rows)) {
      if (!isRecord(row)) continue
      const entryId = stringOf(row.entryId)
      if (entryId !== null) entryIds.add(entryId)
      const moduleName = stringOf(row.moduleName)
      if (moduleName !== null) moduleNames.add(moduleName)
    }
  }

  let loaded = 0
  let abnormal = 0
  let disabled = 0
  const seen = new Set<string>()
  for (const plugin of plugins) {
    if (!isRecord(plugin)) continue
    const entryId = stringOf(plugin.entryId)
    const moduleName = stringOf(plugin.moduleName)
    const matched =
      (entryId !== null && entryIds.has(entryId)) ||
      (moduleName !== null && moduleNames.has(moduleName))
    if (!matched) continue
    const identity = entryId ?? moduleName ?? ''
    if (seen.has(identity)) continue
    seen.add(identity)
    if (plugin.enabled !== true) disabled += 1
    else if (plugin.fiberPhase === 'active') loaded += 1
    else abnormal += 1
  }

  // A disabled bundle has no live loader entries, so its rows are counted
  // from the bundle patch itself.
  for (const bundle of disabledBundles) {
    const rows = arrayOf(bundle.rows)
    if (rows.length === 0) {
      disabled += 1
      continue
    }
    for (const row of rows) {
      if (!isRecord(row)) continue
      const identity = stringOf(row.entryId) ?? stringOf(row.moduleName) ?? ''
      if (seen.has(identity)) continue
      seen.add(identity)
      disabled += 1
    }
  }

  return { loaded, abnormal, disabled, marketEnabled }
}

/** The two live counts are useful only when there is something to report. */
export function startupBody(
  summary: StartupSummary,
  updatable: number | null,
  connected = 0,
  resumable = 0,
): string {
  const parts = [`共有${summary.loaded}个插件成功加载`]
  if (connected > 0) parts.push(`${connected}个mcp服务器已连接`)
  parts.push(`${summary.abnormal}个插件运行异常`, `${summary.disabled}个插件未启用`)
  if (summary.marketEnabled && updatable !== null) parts.push(`${updatable}个插件可升级`)
  if (resumable > 0) parts.push(`${resumable}个中断会话可继续`)
  return parts.join('，')
}

function connectedServers(ctx: HostContext): number {
  let count = 0
  for (const status of mcpServers(ctx)?.values() ?? []) {
    if (status.state === 'connected') count += 1
  }
  return count
}

async function waitForFirstAttempts(ctx: HostContext, signal: AbortSignal): Promise<void> {
  const manager = ctx.get('mcpManager')
  if (isRecord(manager) && typeof manager.whenSettled === 'function') {
    await manager.whenSettled(signal)
  }
}

const Candidate = z.object({
  status: z.literal('awaiting-decision'),
  sessionId: z.string().min(1),
})

async function resumableSessions(ctx: HostContext, signal: AbortSignal): Promise<number> {
  const resume = ctx.get('sessionAutoResume')
  if (!isRecord(resume) || typeof resume.watch !== 'function') return 0
  // The stream opens with a full snapshot. Returning closes it without making a decision.
  const frames: AsyncIterable<unknown> = resume.watch(signal)
  for await (const frame of frames) {
    if (!isRecord(frame) || signal.aborted) return 0
    const ids = new Set<string>()
    for (const item of arrayOf(frame.items)) {
      const parsed = Candidate.safeParse(item)
      if (parsed.success) ids.add(parsed.data.sessionId)
    }
    return ids.size
  }
  return 0
}

/** Build the reporter; it runs once per process unless `once: false`. */
export function createStartupReporter(options: StartupReporterOptions): StartupReporter {
  const once = options.once !== false
  const updateWaitMs = options.updateWaitMs ?? 5_000
  const marketWaitMs = options.marketWaitMs ?? 8_000
  const settleMs = options.settleMs ?? 100
  const browserEnabled = options.browserEnabled ?? (() => false)
  const integrationsEnabled = options.integrationsEnabled ?? (() => true)
  const hasPage = options.hasPage ?? (() => false)
  let started = false
  let finished = false
  let disposed = false
  let summary: StartupSummary | null = null
  let updatable: number | null = null
  let marketPending = true
  let startedAt = 0
  let learningSince: number | undefined
  let preparing = false
  let pageSeenAt = 0
  let timer: NodeJS.Timeout | null = null

  const wantsMarketReport = (): boolean =>
    started && !disposed && !finished && marketPending && integrationsEnabled()

  const clearTimer = (): void => {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }

  const send = async (): Promise<void> => {
    if (disposed || finished || preparing || summary === null) return
    preparing = true
    clearTimer()
    const resumable = integrationsEnabled() ? await optionalRead(500, resumableSessions) : 0
    preparing = false
    if (disposed) return
    // A stream may close while awaiting the optional session snapshot.
    if (verdict().kind !== 'send') return maybeSend()
    finished = true
    const linked = integrationsEnabled()
    const unlinkedBody = startupBody(summary, null)
    const intent = buildNotification({
      kind: 'startup',
      sessionId: null,
      sessionTitle: null,
      detail: linked
        ? startupBody(summary, updatable, connectedServers(options.ctx), resumable)
        : unlinkedBody,
      target: { kind: 'page', page: 'plugins' },
    })
    const brief = intent.body === unlinkedBody ? intent : { ...intent, unlinkedBody }
    void options.notifier.notify(brief).catch((error: unknown) => {
      options.logger.error(
        { error: error instanceof Error ? error.name : 'unknown' },
        'startup.notify-failed',
      )
    })
  }

  /** Remember the first page that can run the market check. */
  const observePage = (): void => {
    if (pageSeenAt === 0 && hasPage()) pageSeenAt = Date.now()
  }

  /**
   * When the brief can go out: now, at a deadline, or only on the next event.
   *
   * A market reader only needs a stream; the browser lane also needs the
   * page's permission and readiness report. Without the market wait the
   * stream alone must not make a browser-only brief disappear.
   */
  const verdict = ():
    | { readonly kind: 'send' }
    | { readonly kind: 'wait-until'; readonly atMs: number }
    | { readonly kind: 'wait-for-event' } => {
    if (summary === null) return { kind: 'wait-for-event' }
    const needsMarket = wantsMarketReport()
    const browserReady = options.browserPageReady?.() ?? pageSeenAt !== 0
    if (!needsMarket && (!browserEnabled() || browserReady)) return { kind: 'send' }
    // An early market response (or its timeout) cannot shorten the page wait.
    const marketDeadline = !needsMarket
      ? 0
      : pageSeenAt !== 0
        ? pageSeenAt + marketWaitMs
        : startedAt + updateWaitMs
    let pageDeadline = 0
    if (browserEnabled() && !browserReady) {
      const budget = options.pageTiming?.waitMs() ?? updateWaitMs
      pageDeadline = startedAt + budget
      if (options.pageTiming && pageSeenAt !== 0) {
        // Allow a late first handshake to report permission. Reconnects never renew it.
        pageDeadline = Math.max(
          pageDeadline,
          Math.min(startedAt + MAX_PAGE_WAIT_MS, pageSeenAt + 3_000),
        )
      }
    }
    const atMs = Math.max(pageDeadline, marketDeadline)
    return Date.now() >= atMs ? { kind: 'send' } : { kind: 'wait-until', atMs }
  }

  const maybeSend = (): void => {
    if (disposed || finished || preparing) return
    observePage()
    const decision = verdict()
    if (decision.kind === 'send') {
      void send()
      return
    }
    clearTimer()
    if (decision.kind === 'wait-for-event') return
    const delay = Math.max(0, decision.atMs - Date.now())
    timer = setTimeout(() => {
      timer = null
      maybeSend()
    }, delay)
    timer.unref?.()
  }

  let cancelWait: (() => void) | undefined
  const wait = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const deadline = setTimeout(resolve, ms)
      deadline.unref?.()
      cancelWait = () => {
        clearTimeout(deadline)
        cancelWait = undefined
        resolve()
      }
    })

  // Startup reads run in sequence, so only one deadline needs cancellation.
  const optionalRead = async <T>(
    ms: number,
    read: (ctx: HostContext, signal: AbortSignal) => Promise<T>,
  ): Promise<T | undefined> => {
    const controller = new AbortController()
    try {
      return await Promise.race([
        read(options.ctx, controller.signal),
        wait(ms).then(() => undefined),
      ])
    } catch {
      return undefined
    } finally {
      cancelWait?.()
      controller.abort()
    }
  }

  const settle = async (): Promise<void> => {
    try {
      const loader = options.ctx.get('loader')
      if (isRecord(loader) && typeof loader.await === 'function') {
        await Promise.race([(loader.await as () => Promise<void>)(), wait(2_000)])
      }
    } catch {
      // Inventory can still be read when the optional loader is unavailable.
    } finally {
      cancelWait?.()
    }
    if (!disposed) {
      await wait(settleMs)
      cancelWait = undefined
    }
  }

  const collect = async (): Promise<StartupSummary | null> => {
    try {
      const manager = options.ctx.get('pluginManager')
      if (!isRecord(manager) || typeof manager.listPlugins !== 'function') return null
      if (typeof manager.listBundles !== 'function') return null
      const inventory = Promise.all([
        (manager.listPlugins as () => Promise<unknown[]>)(),
        (manager.listBundles as () => Promise<unknown[]>)(),
      ])
      const result = await Promise.race([inventory, wait(2_000)])
      if (result === undefined) return null
      const [plugins, bundles] = result
      return summarizeUserPlugins(arrayOf(plugins), arrayOf(bundles))
    } catch (error: unknown) {
      options.logger.warn(
        { error: error instanceof Error ? error.name : 'unknown' },
        'startup.inventory-failed',
      )
      return null
    } finally {
      cancelWait?.()
    }
  }

  return {
    start() {
      if (started || disposed) return
      started = true
      if (once) {
        const g = globalThis as Record<PropertyKey, unknown>
        if (g[STARTUP_FLAG] === true) {
          finished = true
          return
        }
        g[STARTUP_FLAG] = true
      }
      if (options.pageTiming && browserEnabled()) learningSince = Date.now()
      void (async () => {
        await settle()
        if (disposed) return
        const inventory = await collect()
        if (disposed) return
        if (inventory === null) {
          finished = true
          options.logger.debug({}, 'startup.skipped')
          return
        }
        startedAt = Date.now()
        // A page can attach during the MCP wait, before the brief is ready to send.
        if (!inventory.marketEnabled) marketPending = false
        if (integrationsEnabled()) await optionalRead(1_500, waitForFirstAttempts)
        if (disposed) return
        summary = inventory
        options.logger.debug({ ...summary }, 'startup.summary')
        maybeSend()
      })()
    },
    wantsMarketReport,
    pageAttached() {
      if (disposed || finished) return
      if (pageSeenAt === 0) pageSeenAt = Date.now()
      maybeSend()
    },
    pageReported() {
      if (disposed) return
      if (learningSince !== undefined) {
        const elapsed = Date.now() - learningSince
        if (elapsed < 0 || elapsed > MAX_SAMPLE_MS || !browserEnabled()) {
          learningSince = undefined
        } else if (options.browserPageReady?.() && options.learnablePage?.()) {
          learningSince = undefined
          options.pageTiming?.observe(elapsed)
        }
      }
      maybeSend()
    },
    reportUpdatable(value) {
      if (wantsMarketReport()) {
        marketPending = false
        updatable =
          typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
      }
      // A disabled link may still get an answer that was already in flight.
      maybeSend()
    },
    dispose() {
      disposed = true
      cancelWait?.()
      clearTimer()
    },
  }
}
