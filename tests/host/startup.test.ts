// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NotificationIntent } from '../../src/domain/notification.ts'
import type { HostContext, LoggerLike } from '../../src/host/dsh.ts'
import type { Notifier } from '../../src/host/notifier.ts'
import { createStartupReporter, startupBody, summarizeUserPlugins } from '../../src/host/startup.ts'

const logger: LoggerLike = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

const plugins = [
  { entryId: 'e1', moduleName: 'user-one', enabled: true, fiberPhase: 'active' },
  { entryId: 'e2', moduleName: 'user-two', enabled: true, fiberPhase: 'failed' },
  { entryId: 'e3', moduleName: 'user-off', enabled: false, fiberPhase: null },
  { entryId: 'e4', moduleName: 'dshmarket', enabled: true, fiberPhase: 'active' },
  { entryId: 'e5', moduleName: 'shipped', enabled: true, fiberPhase: 'active' },
]

const bundles = [
  {
    name: 'user-bundle',
    installed: true,
    availability: 'profile',
    enabled: true,
    rows: [
      { entryId: 'e1', moduleName: 'user-one' },
      { entryId: 'e2', moduleName: 'user-two' },
    ],
  },
  {
    name: 'user-off-bundle',
    installed: true,
    availability: 'profile',
    enabled: false,
    rows: [{ entryId: 'e3', moduleName: 'user-off' }],
  },
  {
    name: 'user-disabled-missing',
    installed: true,
    availability: 'profile',
    enabled: false,
    rows: [{ entryId: 'e6', moduleName: 'missing' }],
  },
  {
    name: 'dshmarket',
    installed: true,
    availability: 'profile',
    enabled: true,
    rows: [{ entryId: 'e4', moduleName: 'dshmarket' }],
  },
  {
    name: 'shipped',
    installed: true,
    availability: 'installation',
    enabled: true,
    rows: [{ entryId: 'e5', moduleName: 'shipped' }],
  },
]

describe('startup inventory', () => {
  it('counts only user-installed bundle rows', () => {
    expect(summarizeUserPlugins(plugins, bundles)).toEqual({
      loaded: 2,
      abnormal: 1,
      disabled: 2,
      marketEnabled: true,
    })
  })

  it('detects an enabled installation-wide market without counting its loader row', () => {
    const market = {
      name: 'dshmarket',
      installed: true,
      availability: 'installation',
      enabled: true,
      rows: [{ entryId: 'e4' }],
    }
    expect(summarizeUserPlugins(plugins, [market])).toEqual({
      loaded: 0,
      abnormal: 0,
      disabled: 0,
      marketEnabled: true,
    })
    expect(summarizeUserPlugins(plugins, [{ ...market, installed: false }]).marketEnabled).toBe(
      false,
    )
  })

  it('omits the upgrade clause when the market count is unknown', () => {
    const summary = { loaded: 2, abnormal: 1, disabled: 1, marketEnabled: true }
    expect(startupBody(summary, 3)).toBe(
      '共有2个插件成功加载，1个插件运行异常，1个插件未启用，3个插件可升级',
    )
    expect(startupBody(summary, null)).toBe('共有2个插件成功加载，1个插件运行异常，1个插件未启用')
    expect(startupBody({ ...summary, marketEnabled: false }, 3)).toBe(
      '共有2个插件成功加载，1个插件运行异常，1个插件未启用',
    )
  })
})

describe('startup reporter', () => {
  it('sends one brief to the Plugins page after the inventory settles', async () => {
    const notify = vi.fn(async (_intent: NotificationIntent) => ({
      lane: 'native' as const,
      delivered: true,
    }))
    const ctx = {
      get: (name: string) =>
        name === 'pluginManager'
          ? {
              listPlugins: async () => plugins,
              listBundles: async () => bundles.filter((bundle) => bundle.name !== 'dshmarket'),
            }
          : undefined,
    } as unknown as HostContext
    const reporter = createStartupReporter({
      ctx,
      notifier: { notify } as unknown as Notifier,
      logger,
      once: false,
      settleMs: 0,
      updateWaitMs: 50,
    })
    reporter.start()
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1))
    const intent = notify.mock.calls[0]?.[0] as NotificationIntent
    expect(intent.kind).toBe('startup')
    expect(intent.title).toBe('🚀 DSH 插件启动简报')
    expect(intent.body).toBe('共有1个插件成功加载，1个插件运行异常，2个插件未启用')
    expect(intent.target).toEqual({ kind: 'page', page: 'plugins' })
  })

  function manager(withMarket: boolean): HostContext {
    return {
      get: (name: string) =>
        name === 'pluginManager'
          ? {
              listPlugins: async () => plugins,
              listBundles: async () =>
                withMarket ? bundles : bundles.filter((bundle) => bundle.name !== 'dshmarket'),
            }
          : undefined,
    } as unknown as HostContext
  }

  function makeNotify() {
    return vi.fn(async (_intent: NotificationIntent) => ({
      lane: 'native' as const,
      delivered: true,
    }))
  }

  describe('startup integrations', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    function setup(services: Record<string, unknown>, withMarket = false) {
      const notify = makeNotify()
      const get = vi.fn((name: string) => services[name] ?? manager(withMarket).get(name))
      const settings = { enabled: true }
      const reporter = createStartupReporter({
        ctx: { get } as unknown as HostContext,
        notifier: { notify } as unknown as Notifier,
        logger,
        once: false,
        settleMs: 0,
        integrationsEnabled: () => settings.enabled,
      })
      return { get, notify, settings, reporter }
    }

    const server = (name: string, state: string, configured = true) => ({
      name,
      configured,
      status: { state },
    })
    const candidate = { sessionId: 's1', status: 'awaiting-decision' }

    it.each(['timeout', 'dispose'])('abandons a stalled plugin inventory on %s', async (action) => {
      const pending = Promise.withResolvers<typeof plugins>()
      const { reporter, notify, get } = setup({
        pluginManager: { listPlugins: () => pending.promise, listBundles: async () => bundles },
      })
      reporter.start()
      await vi.advanceTimersByTimeAsync(1)
      expect(get).toHaveBeenCalledWith('pluginManager')
      expect(reporter.wantsMarketReport()).toBe(true)
      if (action === 'dispose') reporter.dispose()
      else await vi.advanceTimersByTimeAsync(2_000)
      expect(reporter.wantsMarketReport()).toBe(false)
      expect(vi.getTimerCount()).toBe(0)

      pending.resolve(plugins)
      reporter.reportUpdatable(3)
      await vi.advanceTimersByTimeAsync(1)
      expect(get).not.toHaveBeenCalledWith('mcpManager')
      expect(get).not.toHaveBeenCalledWith('sessionAutoResume')
      expect(notify).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })

    it('includes live connections and distinct actionable sessions in the requested order', async () => {
      const closed = vi.fn()
      const decide = vi.fn()
      const services = {
        mcpManager: {
          list: () => [
            server('docs', 'connected'),
            server('wiki', 'connected'),
            server('docs', 'connected'),
            server('removed', 'connected', false),
            server('disabled', 'disabled'),
            server('offline', 'failed'),
            server('starting', 'connecting'),
            server('retry', 'reconnecting'),
            null,
          ],
        },
        sessionAutoResume: {
          decide,
          async *watch() {
            try {
              yield {
                items: [
                  candidate,
                  candidate,
                  null,
                  ...['queued', 'resuming', 'resumed', 'failed'].map((status) => ({
                    sessionId: status,
                    status,
                  })),
                ],
                earlierRuns: [{ ...candidate, sessionId: 'old' }],
              }
              yield { items: [] }
            } finally {
              closed()
            }
          },
        },
      }
      const { reporter, notify } = setup(services, true)
      reporter.start()
      reporter.reportUpdatable(3)
      await vi.advanceTimersByTimeAsync(5)
      expect(notify).toHaveBeenCalledOnce()
      expect(notify.mock.calls[0]?.[0].body).toBe(
        '共有2个插件成功加载，2个mcp服务器已连接，1个插件运行异常，2个插件未启用，3个插件可升级，1个中断会话可继续',
      )
      expect(notify.mock.calls[0]?.[0].unlinkedBody).toBe(
        '共有2个插件成功加载，1个插件运行异常，2个插件未启用',
      )
      expect(closed).toHaveBeenCalledOnce()
      expect(decide).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })

    it('does not request a known absent market while MCP is settling', async () => {
      const firstAttempt = Promise.withResolvers<void>()
      const { reporter, notify } = setup({
        mcpManager: { whenSettled: () => firstAttempt.promise },
      })
      reporter.start()
      await vi.advanceTimersByTimeAsync(1)
      reporter.pageAttached()
      expect(reporter.wantsMarketReport()).toBe(false)
      expect(notify).not.toHaveBeenCalled()
      firstAttempt.resolve()
      await vi.advanceTimersByTimeAsync(1)
      expect(notify).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    })

    it('uses the latest snapshot after first attempts and the market wait, not the configured rows', async () => {
      const firstAttempt = Promise.withResolvers<void>()
      const list = vi.fn(() => [server('docs', 'connected')])
      const watch = vi.fn(async function* () {
        yield { items: [] }
      })
      const { reporter, notify } = setup(
        {
          mcpManager: { list, whenSettled: () => firstAttempt.promise },
          sessionAutoResume: { watch },
        },
        true,
      )
      reporter.start()
      await vi.advanceTimersByTimeAsync(1)
      reporter.reportUpdatable(null)
      expect(notify).not.toHaveBeenCalled()
      expect(watch).not.toHaveBeenCalled()
      firstAttempt.resolve()
      await vi.advanceTimersByTimeAsync(1)
      expect(notify.mock.calls[0]?.[0].body).toBe(
        '共有2个插件成功加载，1个mcp服务器已连接，1个插件运行异常，2个插件未启用',
      )
      expect(list).toHaveBeenCalledOnce()
      expect(watch).toHaveBeenCalledOnce()
    })

    it('does not wait indefinitely for optional services, even if they ignore abort', async () => {
      const signals: AbortSignal[] = []
      function stuck(signal: AbortSignal) {
        signals.push(signal)
        return new Promise<void>(() => {})
      }
      const { reporter, notify } = setup({
        mcpManager: { whenSettled: stuck, list: () => [server('docs', 'connected')] },
        sessionAutoResume: {
          async *watch(signal: AbortSignal) {
            await stuck(signal)
            yield {}
          },
        },
      })
      reporter.start()
      await vi.advanceTimersByTimeAsync(2_010)
      expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
      expect(notify).toHaveBeenCalledOnce()
      expect(notify.mock.calls[0]?.[0].body).toContain('1个mcp服务器已连接')
      expect(vi.getTimerCount()).toBe(0)
    })

    it('keeps the other fields if one service throws or returns invalid rows', async () => {
      const { reporter, notify } = setup({
        mcpManager: {
          list() {
            throw new Error('unavailable')
          },
        },
        sessionAutoResume: {
          async *watch() {
            yield { items: [candidate, { status: candidate.status }] }
          },
        },
      })
      reporter.start()
      await vi.advanceTimersByTimeAsync(5)
      expect(notify.mock.calls[0]?.[0].body).toBe(
        '共有1个插件成功加载，1个插件运行异常，2个插件未启用，1个中断会话可继续',
      )
    })

    it('skips all optional services when disabled', async () => {
      const { get, reporter, notify, settings } = setup({}, true)
      settings.enabled = false
      reporter.start()
      await vi.advanceTimersByTimeAsync(5)
      expect(get).not.toHaveBeenCalledWith('sessionAutoResume')
      expect(get).not.toHaveBeenCalledWith('mcpManager')
      expect(notify).toHaveBeenCalledOnce()
    })

    it.each(['disable', 'dispose'])('drops in-flight extras on %s', async (action) => {
      const list = vi.fn(() => [server('docs', 'connected')])
      const first = Promise.withResolvers<void>()
      const { reporter, notify, settings } = setup(
        {
          mcpManager: { list },
          sessionAutoResume: {
            async *watch() {
              await first.promise
              yield { items: [candidate] }
            },
          },
        },
        true,
      )
      reporter.start()
      reporter.reportUpdatable(4)
      await vi.advanceTimersByTimeAsync(1)
      if (action === 'dispose') reporter.dispose()
      else settings.enabled = false
      first.resolve()
      await vi.advanceTimersByTimeAsync(1)
      if (action === 'dispose') expect(notify).not.toHaveBeenCalled()
      else
        expect(notify.mock.calls[0]?.[0].body).toBe(
          '共有2个插件成功加载，1个插件运行异常，2个插件未启用',
        )
      expect(list).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it.each(['pending', 'settled', 'absent'])(
    'releases startup timers on dispose with a %s loader',
    async (state) => {
      vi.useFakeTimers()
      try {
        const notify = makeNotify()
        const loader = {
          await: () => (state === 'pending' ? new Promise<void>(() => {}) : Promise.resolve()),
        }
        const get = vi.fn(() => (state === 'absent' ? undefined : loader))
        const reporter = createStartupReporter({
          ctx: { get } as unknown as HostContext,
          notifier: { notify } as unknown as Notifier,
          logger,
          once: false,
        })
        reporter.start()
        await vi.advanceTimersByTimeAsync(1)
        expect(vi.getTimerCount()).toBe(1)
        reporter.dispose()
        await vi.advanceTimersByTimeAsync(0)
        expect(vi.getTimerCount()).toBe(0)
        expect(get).not.toHaveBeenCalledWith('pluginManager')
        expect(notify).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it.each(['loader', 'pluginManager'])(
    'handles a synchronous %s service failure',
    async (service) => {
      vi.useFakeTimers()
      try {
        const notify = makeNotify()
        const ctx = {
          get(name: string) {
            if (name === service) throw new Error('unavailable')
            return manager(false).get(name)
          },
        } as unknown as HostContext
        const reporter = createStartupReporter({
          ctx,
          notifier: { notify } as unknown as Notifier,
          logger,
          once: false,
        })
        reporter.start()
        await vi.advanceTimersByTimeAsync(150)
        expect(reporter.wantsMarketReport()).toBe(false)
        expect(notify).toHaveBeenCalledTimes(service === 'loader' ? 1 : 0)
        reporter.dispose()
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('sends as soon as an early market report lands, without re-arming the wait', async () => {
    vi.useFakeTimers()
    try {
      const notify = makeNotify()
      const reporter = createStartupReporter({
        ctx: manager(true),
        notifier: { notify } as unknown as Notifier,
        logger,
        once: false,
        settleMs: 30,
        updateWaitMs: 10_000,
      })
      reporter.start()
      reporter.reportUpdatable(3)
      await vi.advanceTimersByTimeAsync(40)
      expect(notify).toHaveBeenCalledTimes(1)
      expect((notify.mock.calls[0]?.[0] as NotificationIntent | undefined)?.body).toContain(
        '3个插件可升级',
      )
      reporter.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([false, true])(
    'keeps the base brief without market wait (browser: %s)',
    async (browser) => {
      vi.useFakeTimers()
      try {
        const notify = makeNotify()
        const reporter = createStartupReporter({
          ctx: manager(true),
          notifier: { notify } as unknown as Notifier,
          logger,
          once: false,
          settleMs: 0,
          browserEnabled: () => browser,
          integrationsEnabled: () => false,
        })
        reporter.start()
        expect(reporter.wantsMarketReport()).toBe(false)
        reporter.reportUpdatable(3)
        await vi.advanceTimersByTimeAsync(10)
        if (browser) {
          expect(notify).not.toHaveBeenCalled()
          reporter.pageAttached()
        }
        expect(notify).toHaveBeenCalledOnce()
        expect(notify.mock.calls[0]?.[0].body).toContain('成功加载')
        expect(notify.mock.calls[0]?.[0].body).not.toContain('可升级')
        reporter.dispose()
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('waits for browser capabilities, not just the stream, with market integration off', async () => {
    vi.useFakeTimers()
    try {
      let ready = false
      const notify = makeNotify()
      const reporter = createStartupReporter({
        ctx: manager(true),
        notifier: { notify } as unknown as Notifier,
        logger,
        once: false,
        settleMs: 0,
        browserEnabled: () => true,
        browserPageReady: () => ready,
        integrationsEnabled: () => false,
      })
      reporter.start()
      await vi.advanceTimersByTimeAsync(10)
      reporter.pageAttached()
      expect(notify).not.toHaveBeenCalled()
      ready = true
      reporter.pageReported()
      expect(notify).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(notify).toHaveBeenCalledOnce()
      reporter.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores an in-flight report if integrations were disabled after the stream opened', async () => {
    vi.useFakeTimers()
    try {
      let enabled = true
      const notify = makeNotify()
      const reporter = createStartupReporter({
        ctx: manager(true),
        notifier: { notify } as unknown as Notifier,
        logger,
        once: false,
        settleMs: 0,
        integrationsEnabled: () => enabled,
      })
      reporter.start()
      reporter.pageAttached()
      await vi.advanceTimersByTimeAsync(10)
      expect(reporter.wantsMarketReport()).toBe(true)
      expect(notify).not.toHaveBeenCalled()
      enabled = false
      expect(reporter.wantsMarketReport()).toBe(false)
      reporter.reportUpdatable(3)
      expect(notify).toHaveBeenCalledOnce()
      expect(notify.mock.calls[0]?.[0].body).not.toContain('可升级')
      enabled = true
      expect(reporter.wantsMarketReport()).toBe(false)
      await vi.advanceTimersByTimeAsync(8_000)
      expect(notify).toHaveBeenCalledOnce()
      reporter.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for the market on a desktop host too', async () => {
    vi.useFakeTimers()
    try {
      const notify = makeNotify()
      const reporter = createStartupReporter({
        ctx: manager(true),
        notifier: { notify } as unknown as Notifier,
        logger,
        once: false,
        settleMs: 0,
        updateWaitMs: 50,
      })
      reporter.start()
      await vi.advanceTimersByTimeAsync(10)
      expect(notify).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(60)
      expect(notify).toHaveBeenCalledTimes(1)
      expect((notify.mock.calls[0]?.[0] as NotificationIntent | undefined)?.body).not.toContain(
        '可升级',
      )
      reporter.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends without the upgrade clause once the short wait expires', async () => {
    vi.useFakeTimers()
    try {
      const notify = makeNotify()
      const reporter = createStartupReporter({
        ctx: manager(true),
        notifier: { notify } as unknown as Notifier,
        logger,
        once: false,
        settleMs: 0,
        updateWaitMs: 50,
      })
      reporter.start()
      await vi.advanceTimersByTimeAsync(60)
      expect(notify).toHaveBeenCalledTimes(1)
      expect((notify.mock.calls[0]?.[0] as NotificationIntent | undefined)?.body).not.toContain(
        '可升级',
      )
      reporter.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends as soon as the page reports an unavailable market', async () => {
    vi.useFakeTimers()
    try {
      const notify = makeNotify()
      const reporter = createStartupReporter({
        ctx: manager(true),
        notifier: { notify } as unknown as Notifier,
        logger,
        once: false,
        settleMs: 0,
        updateWaitMs: 50,
        marketWaitMs: 10_000,
        browserEnabled: () => true,
        hasPage: () => true,
      })
      reporter.start()
      await vi.advanceTimersByTimeAsync(10)
      expect(notify).not.toHaveBeenCalled()
      reporter.reportUpdatable(null)
      await vi.advanceTimersByTimeAsync(0)
      expect(notify).toHaveBeenCalledTimes(1)
      expect((notify.mock.calls[0]?.[0] as NotificationIntent | undefined)?.body).not.toContain(
        '可升级',
      )
      reporter.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends immediately when the report arrives during the wait', async () => {
    vi.useFakeTimers()
    try {
      const notify = makeNotify()
      const reporter = createStartupReporter({
        ctx: manager(true),
        notifier: { notify } as unknown as Notifier,
        logger,
        once: false,
        settleMs: 0,
        updateWaitMs: 10_000,
      })
      reporter.start()
      await vi.advanceTimersByTimeAsync(1)
      expect(notify).not.toHaveBeenCalled()
      reporter.reportUpdatable(2)
      await vi.advanceTimersByTimeAsync(0)
      expect(notify).toHaveBeenCalledTimes(1)
      expect((notify.mock.calls[0]?.[0] as NotificationIntent | undefined)?.body).toContain(
        '2个插件可升级',
      )
      reporter.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('startup page wait', () => {
  it('waits for the first page when the browser lane is on', async () => {
    vi.useFakeTimers()
    try {
      let open = false
      const notify = vi.fn(async (_intent: NotificationIntent) => ({
        lane: 'browser' as const,
        delivered: true,
      }))
      const reporter = createStartupReporter({
        ctx: {
          get: (name: string) =>
            name === 'pluginManager'
              ? {
                  listPlugins: async () => plugins,
                  listBundles: async () => bundles.filter((b) => b.name !== 'dshmarket'),
                }
              : undefined,
        } as unknown as HostContext,
        notifier: { notify } as unknown as Notifier,
        logger,
        once: false,
        settleMs: 0,
        updateWaitMs: 1_000,
        browserEnabled: () => true,
        hasPage: () => open,
      })
      reporter.start()
      await vi.advanceTimersByTimeAsync(20)
      expect(notify).not.toHaveBeenCalled()
      open = true
      reporter.pageAttached()
      await vi.advanceTimersByTimeAsync(10)
      expect(notify).toHaveBeenCalledTimes(1)
      reporter.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits five seconds for a page by default', async () => {
    vi.useFakeTimers()
    try {
      const notify = vi.fn(async (_intent: NotificationIntent) => ({
        lane: 'native' as const,
        delivered: true,
      }))
      const reporter = createStartupReporter({
        ctx: {
          get: (name: string) =>
            name === 'pluginManager'
              ? { listPlugins: async () => plugins, listBundles: async () => bundles }
              : undefined,
        } as unknown as HostContext,
        notifier: { notify } as unknown as Notifier,
        logger,
        once: false,
        settleMs: 0,
        browserEnabled: () => true,
        hasPage: () => false,
      })
      reporter.start()
      await vi.advanceTimersByTimeAsync(1)
      await vi.advanceTimersByTimeAsync(4_900)
      expect(notify).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(200)
      expect(notify).toHaveBeenCalledTimes(1)
      reporter.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('measures the market window from the page attach', async () => {
    vi.useFakeTimers()
    try {
      const notify = vi.fn(async (_intent: NotificationIntent) => ({
        lane: 'browser' as const,
        delivered: true,
      }))
      const reporter = createStartupReporter({
        ctx: {
          get: (name: string) =>
            name === 'pluginManager'
              ? { listPlugins: async () => plugins, listBundles: async () => bundles }
              : undefined,
        } as unknown as HostContext,
        notifier: { notify } as unknown as Notifier,
        logger,
        once: false,
        settleMs: 0,
        updateWaitMs: 10_000,
        marketWaitMs: 400,
        browserEnabled: () => true,
        hasPage: () => false,
      })
      reporter.start()
      await vi.advanceTimersByTimeAsync(100)
      expect(notify).not.toHaveBeenCalled()
      reporter.pageAttached()
      await vi.advanceTimersByTimeAsync(300)
      expect(notify).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(150)
      expect(notify).toHaveBeenCalledTimes(1)
      expect((notify.mock.calls[0]?.[0] as NotificationIntent | undefined)?.body).not.toContain(
        '可升级',
      )
      reporter.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not wait for a page when the browser lane is off', async () => {
    vi.useFakeTimers()
    try {
      const notify = vi.fn(async (_intent: NotificationIntent) => ({
        lane: 'native' as const,
        delivered: true,
      }))
      const reporter = createStartupReporter({
        ctx: {
          get: (name: string) =>
            name === 'pluginManager'
              ? {
                  listPlugins: async () => plugins,
                  listBundles: async () => bundles.filter((b) => b.name !== 'dshmarket'),
                }
              : undefined,
        } as unknown as HostContext,
        notifier: { notify } as unknown as Notifier,
        logger,
        once: false,
        settleMs: 0,
        updateWaitMs: 1_000,
        browserEnabled: () => false,
        hasPage: () => false,
      })
      reporter.start()
      await vi.advanceTimersByTimeAsync(20)
      expect(notify).toHaveBeenCalledTimes(1)
      reporter.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('startup market wait', () => {
  it('waits past the page window for the page market check', async () => {
    vi.useFakeTimers()
    try {
      const notify = vi.fn(async (_intent: NotificationIntent) => ({
        lane: 'browser' as const,
        delivered: true,
      }))
      const reporter = createStartupReporter({
        ctx: {
          get: (name: string) =>
            name === 'pluginManager'
              ? { listPlugins: async () => plugins, listBundles: async () => bundles }
              : undefined,
        } as unknown as HostContext,
        notifier: { notify } as unknown as Notifier,
        logger,
        once: false,
        settleMs: 0,
        updateWaitMs: 50,
        marketWaitMs: 500,
        browserEnabled: () => true,
        hasPage: () => true,
      })
      reporter.start()
      await vi.advanceTimersByTimeAsync(100)
      expect(notify).not.toHaveBeenCalled()
      reporter.reportUpdatable(3)
      await vi.advanceTimersByTimeAsync(0)
      expect(notify).toHaveBeenCalledTimes(1)
      expect((notify.mock.calls[0]?.[0] as NotificationIntent | undefined)?.body).toContain(
        '3个插件可升级',
      )
      reporter.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
