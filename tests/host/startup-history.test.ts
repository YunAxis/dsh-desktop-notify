// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostContext, LoggerLike } from '../../src/host/dsh.ts'
import type { Notifier } from '../../src/host/notifier.ts'
import { createStartupReporter } from '../../src/host/startup.ts'
import { createStartupHistory, pageWaitMs } from '../../src/host/startup-history.ts'

afterEach(() => vi.useRealTimers())

function boot(resume?: { watch: () => AsyncIterable<unknown> }) {
  vi.useFakeTimers()
  const notify = vi.fn(async () => ({ lane: 'browser', delivered: true }))
  const observe = vi.fn()
  const state = { ready: false, local: true }
  const reporter = createStartupReporter({
    ctx: {
      get: (name: string) =>
        name === 'pluginManager'
          ? {
              listPlugins: async () => [],
              listBundles: async () => [{ name: 'dshmarket', installed: true, enabled: true }],
            }
          : name === 'sessionAutoResume'
            ? resume
            : undefined,
    } as unknown as HostContext,
    notifier: { notify } as unknown as Notifier,
    logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as LoggerLike,
    once: false,
    settleMs: 0,
    browserEnabled: () => true,
    browserPageReady: () => state.ready,
    learnablePage: () => state.local,
    pageTiming: { waitMs: () => 12_000, observe },
  })
  reporter.start()
  return { reporter, state, notify, observe }
}

describe('adaptive startup timing', () => {
  it('starts conservatively, tracks slow boots, bounds outliers and forgets old ones', () => {
    expect(pageWaitMs([])).toBe(12_000)
    expect(pageWaitMs([100, 500, 1000])).toBe(5_000)
    expect(pageWaitMs([600, 1300, 16000])).toBe(21_500)
    expect(pageWaitMs([45000])).toBe(30_000)
    expect(pageWaitMs([NaN, -3, 80000])).toBe(12_000)
    const fast = Array<number>(9).fill(800)
    expect(pageWaitMs([...fast, 18000])).toBe(24_000)
    expect(pageWaitMs([18000, ...fast])).toBe(5_000)
  })
  it('persists only bounded durations once per launch, ignoring corrupt history', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ddn-timing-'))
    try {
      const path = join(dir, 'web-startup-ms.v1.json')
      await writeFile(path, 'invalid')
      const first = createStartupHistory(dir)
      await first.ready
      expect(first.waitMs()).toBe(12_000)
      first.observe(65_000)
      first.observe(16_000)
      first.observe(1)
      await first.flush()
      expect(await readFile(path, 'utf8')).toBe('[16000]')
      const next = createStartupHistory(dir)
      await next.ready
      expect(next.waitMs()).toBe(21_500)
      await writeFile(path, 'x'.repeat(1024))
      const bad = createStartupHistory(dir)
      await bad.ready
      expect(bad.waitMs()).toBe(12_000)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it.each(['early', 'expired'])(
    'keeps waiting for the browser when market is %s',
    async (market) => {
      const { reporter, state, notify, observe } = boot()
      await vi.advanceTimersByTimeAsync(100)
      reporter.pageAttached()
      if (market === 'early') reporter.reportUpdatable(2)
      await vi.advanceTimersByTimeAsync(9000)
      expect(notify).not.toHaveBeenCalled()
      state.ready = true
      reporter.pageReported()
      await vi.advanceTimersByTimeAsync(0)
      expect(notify).toHaveBeenCalledOnce()
      expect(observe).toHaveBeenCalledExactlyOnceWith(9100)
      reporter.dispose()
    },
  )
  it('rechecks browser readiness if the stream closes during the session snapshot', async () => {
    const pending = Promise.withResolvers<void>()
    const watch = vi.fn(async function* () {
      await pending.promise
      yield { items: [] }
    })
    const { reporter, state, notify } = boot({ watch })
    await vi.advanceTimersByTimeAsync(100)
    reporter.pageAttached()
    reporter.reportUpdatable(0)
    state.ready = true
    reporter.pageReported()
    expect(watch).toHaveBeenCalledOnce()
    state.ready = false
    pending.resolve()
    await vi.advanceTimersByTimeAsync(2000)
    expect(notify).not.toHaveBeenCalled()
    state.ready = true
    reporter.pageReported()
    await vi.advanceTimersByTimeAsync(13000)
    expect(notify).toHaveBeenCalledOnce()
    reporter.dispose()
  })

  it('does not train on a browser opened long after fallback', async () => {
    const { reporter, state, notify, observe } = boot()
    await vi.advanceTimersByTimeAsync(45001)
    expect(notify).toHaveBeenCalledOnce()
    state.ready = true
    reporter.pageReported()
    expect(observe).not.toHaveBeenCalled()
    reporter.dispose()
  })

  it('gives a late handshake time to finish without extending on reconnect', async () => {
    const { reporter, state, notify, observe } = boot()
    await vi.advanceTimersByTimeAsync(11_800)
    reporter.pageAttached()
    reporter.reportUpdatable(0)
    await vi.advanceTimersByTimeAsync(2300)
    reporter.pageAttached()
    expect(notify).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(710)
    expect(notify).toHaveBeenCalledOnce()
    state.ready = true
    state.local = false
    reporter.pageReported()
    expect(observe).not.toHaveBeenCalled()
    state.local = true
    reporter.pageReported()
    reporter.pageReported()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(observe).toHaveBeenCalledExactlyOnceWith(14810)
    expect(notify).toHaveBeenCalledOnce()
    reporter.dispose()
  })
})
