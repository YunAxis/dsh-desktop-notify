// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as notification from '../../src/domain/notification.ts'
import type { HostContext, LoggerLike } from '../../src/host/dsh.ts'
import { startMcpNotices } from '../../src/host/mcp-notices.ts'
import type { Notifier } from '../../src/host/notifier.ts'

const statusEvent = 'mcp-manager/status'
const settingsEvent = 'loader/volatile-update'

function server(name: string, state: string, reason?: string, configured = true) {
  return { name, configured, status: { state, reason } }
}
const failure = server('docs', 'failed', 'gave-up')

function setup(rows: readonly unknown[], enabled = true, waiting = false) {
  const events = new Map<string, () => void>()
  const effects: (() => void)[] = []
  const list = vi.fn<() => readonly unknown[]>(() => rows)
  const logger: LoggerLike = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const notify = vi.fn<Notifier['notify']>(async () => ({ lane: 'browser', delivered: true }))
  const ctx = {
    get: (key: string) => (key === 'mcpManager' ? { list } : undefined),
    effect(start: () => () => void) {
      effects.push(start())
    },
    on(name: string, fn: () => void, options: unknown) {
      expect(options).toEqual(name === statusEvent ? { global: true } : undefined)
      events.set(name, fn)
      return () => events.delete(name)
    },
  } as unknown as HostContext
  const settings = { enabled, waiting }
  const pageReported = startMcpNotices(ctx, {
    enabled: () => settings.enabled,
    waitingForPage: () => settings.waiting,
    notifier: { notify, enqueue: vi.fn() },
    logger,
  })
  return {
    notify,
    logger,
    list,
    events,
    pageReported,
    settings,
    update(next: readonly unknown[]) {
      list.mockReturnValue(next)
      events.get(statusEvent)?.()
    },
    toggle(value: boolean) {
      settings.enabled = value
      events.get(settingsEvent)?.()
    },
    dispose() {
      for (const effect of effects) effect()
    },
  }
}

describe('MCP connection failures', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('notifies already failed servers, never raw diagnostics, removed records or malformed names', async () => {
    const test = setup([
      {
        ...failure,
        status: { ...failure.status, lastError: 'https://secret.invalid/?token=secret' },
        authorization: { url: 'secret' },
      },
      server('bad\nname', 'failed'),
      server('https://secret.invalid', 'failed'),
      server('x'.repeat(33), 'failed'),
      server('removed', 'failed', 'cleanup', false),
      null,
      { status: failure.status },
    ])
    await vi.advanceTimersByTimeAsync(0)
    expect(test.notify).toHaveBeenCalledExactlyOnceWith({
      kind: 'mcp-failure',
      title: '⚠️ DSH MCP服务器无法连接',
      body: 'docs：已达重试上限',
      target: { kind: 'page', page: 'plugins' },
    })
    test.dispose()
    expect(test.events.size).toBe(0)
  })

  it('suppresses retries, deliberate sign-out, inactive servers and repeated authorization events', async () => {
    const test = setup([server('docs', 'waiting-authorization', 'missing')])
    await vi.advanceTimersByTimeAsync(0)
    for (const state of [
      'disabled',
      'closed',
      'connecting',
      'reconnecting',
      'connected',
      'unknown',
    ]) {
      test.update([server('docs', state)])
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(test.notify).not.toHaveBeenCalled()
    test.update([failure])
    await vi.advanceTimersByTimeAsync(0)
    test.update([failure])
    test.update([failure, server('wiki', 'waiting-credentials')])
    await vi.advanceTimersByTimeAsync(0)
    expect(test.notify.mock.calls.map(([intent]) => intent.body)).toEqual([
      'docs：已达重试上限',
      'wiki：缺少凭据',
    ])
  })

  it.each(['connected', 'disabled', 'closed', 'removed'])(
    'rearms a server after %s',
    async (state) => {
      const test = setup([failure])
      await vi.advanceTimersByTimeAsync(0)
      test.update(state === 'removed' ? [] : [server('docs', state)])
      await vi.advanceTimersByTimeAsync(0)
      test.update([failure])
      await vi.advanceTimersByTimeAsync(0)
      expect(test.notify).toHaveBeenCalledTimes(2)
    },
  )

  it('frees recovered slots before admitting earlier failures from the same snapshot', async () => {
    const ongoing = Array.from({ length: 255 }, (_, i) => server(`s${i}`, 'failed'))
    const test = setup([server('docs', 'connected'), ...ongoing, server('last', 'failed')])
    await vi.advanceTimersByTimeAsync(0)
    expect(test.notify).toHaveBeenCalledTimes(256)
    test.notify.mockClear()

    const rows = [failure, server('extra', 'failed'), ...ongoing, server('last', 'connected')]
    test.update(rows)
    await vi.advanceTimersByTimeAsync(0)
    expect(test.notify.mock.calls.map(([intent]) => intent.body)).toEqual(['docs：已达重试上限'])
    test.update(rows)
    await vi.advanceTimersByTimeAsync(0)
    expect(test.notify).toHaveBeenCalledOnce()
    test.dispose()
  })

  it('reads once per promise burst and never rebuilds ongoing failure notices', async () => {
    const rows = Array.from({ length: 128 }, (_, i) => server(`s${i}`, 'failed'))
    const test = setup(rows)
    await vi.advanceTimersByTimeAsync(0)
    expect(test.notify).toHaveBeenCalledTimes(rows.length)
    test.notify.mockClear()
    test.list.mockClear()
    const build = vi.spyOn(notification, 'buildMcpFailureNotice')
    try {
      for (let i = 0; i < 32; i++) {
        test.update(rows)
        await Promise.resolve()
      }
      await vi.advanceTimersByTimeAsync(0)
      expect({ reads: test.list.mock.calls.length, builds: build.mock.calls.length }).toEqual({
        reads: 1,
        builds: 0,
      })
      expect(test.notify).not.toHaveBeenCalled()
    } finally {
      build.mockRestore()
      test.dispose()
    }
  })

  it('ignores transient failures resolved by another promise in the same burst', async () => {
    const test = setup([])
    await vi.advanceTimersByTimeAsync(0)
    test.update([failure])
    await Promise.resolve()
    test.update([server('docs', 'connected'), server('wiki', 'waiting-credentials')])
    await vi.advanceTimersByTimeAsync(0)
    expect(test.notify.mock.calls.map(([notice]) => notice.body)).toEqual(['wiki：缺少凭据'])
    test.dispose()
  })

  it('coalesces a burst before reading the current snapshot and ignores a recovered failure', async () => {
    const test = setup([])
    await vi.advanceTimersByTimeAsync(0)
    test.list.mockClear()
    test.update([failure])
    test.update([server('docs', 'connected')])
    await vi.advanceTimersByTimeAsync(0)
    expect(test.list).toHaveBeenCalledOnce()
    expect(test.notify).not.toHaveBeenCalled()
  })

  it('waits for a browser receiver at startup, then sends only failures that still exist', async () => {
    const test = setup([failure], true, true)
    test.pageReported()
    await vi.advanceTimersByTimeAsync(500)
    test.update([server('other', 'failed', 'load')])
    expect(test.notify).not.toHaveBeenCalled()
    test.settings.waiting = false
    test.pageReported()
    await vi.advanceTimersByTimeAsync(1)
    expect(test.notify.mock.calls[0]?.[0].body).toBe('other：加载失败')
    test.pageReported()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(test.notify).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('waits for readiness when enabled live and ignores unrelated settings changes', async () => {
    const test = setup([failure], false, true)
    test.toggle(true)
    await vi.advanceTimersByTimeAsync(100)
    expect(test.list).not.toHaveBeenCalled()
    test.settings.waiting = false
    test.pageReported()
    await vi.advanceTimersByTimeAsync(0)
    expect(test.notify).toHaveBeenCalledOnce()
    test.toggle(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(test.list).toHaveBeenCalledOnce()
  })

  it('releases the startup gate for native fallback and cancels it on unload', async () => {
    const test = setup([failure], true, true)
    const unloaded = setup([failure], true, true)
    unloaded.dispose()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(test.notify).toHaveBeenCalledOnce()
    expect(unloaded.list).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never queries while disabled and cancels queued work on disable or disposal', async () => {
    const test = setup([failure], false)
    test.update([failure])
    await vi.advanceTimersByTimeAsync(0)
    expect(test.list).not.toHaveBeenCalled()
    test.toggle(true)
    test.toggle(false)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(test.notify).not.toHaveBeenCalled()
    test.toggle(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(test.notify).toHaveBeenCalledOnce()
    test.update([server('other', 'failed')])
    test.dispose()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(test.notify).toHaveBeenCalledOnce()
  })

  it('ignores manager faults and contains delivery rejections without repeating the outage', async () => {
    const test = setup([failure])
    test.list.mockImplementationOnce(() => {
      throw new Error('secret')
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(test.notify).not.toHaveBeenCalled()
    test.notify.mockRejectedValueOnce(new Error('secret'))
    test.update([failure])
    await vi.advanceTimersByTimeAsync(0)
    test.update([failure])
    await vi.advanceTimersByTimeAsync(0)
    expect(test.notify).toHaveBeenCalledOnce()
    expect(test.logger.error).toHaveBeenCalledExactlyOnceWith(
      { kind: 'mcp-failure' },
      'notification.failed',
    )
  })
})
