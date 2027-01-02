// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import { type ActivatorDeps, createActivator } from '../../src/host/activator.ts'
import type { LoggerLike } from '../../src/host/dsh.ts'
import { buildDeepLink } from '../../src/host/entry-url.ts'
import type { Launcher } from '../../src/host/launcher.ts'
import { PageRegistry } from '../../src/host/page-registry.ts'
import type { SseHub } from '../../src/host/sse-channel.ts'
import type { ClickEntry, NavigateCommand, Runtime } from '../../src/shared/contract.ts'
import { type ClickId, makePageId } from '../../src/shared/ids.ts'

const NOW = 1_767_225_600_000
const ORIGIN = 'http://127.0.0.1:3080'
const pageId = makePageId(() => 0xab / 256)

const logger: LoggerLike = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

function setup(
  runtime: Runtime = 'web',
  overrides: Pick<ActivatorDeps, 'raiseWindow' | 'waitForDesktop'> = {},
) {
  let current: Runtime = runtime
  const registry = new PageRegistry({ now: () => NOW })
  const commands: NavigateCommand[] = []
  const hub = {
    sendNavigate: vi.fn((_: string, command: NavigateCommand) => {
      commands.push(command)
      return true
    }),
  } as unknown as SseHub
  const launcher = { open: vi.fn(async () => ({ ok: true as const })) } as unknown as Launcher & {
    open: ReturnType<typeof vi.fn>
  }
  const activator = createActivator({
    ...overrides,
    registry,
    hub,
    deepLink: (target) => buildDeepLink(ORIGIN, target),
    launcher,
    now: () => NOW,
    log: logger,
    runtime: () => current,
    makeClickId: () => 'c_0123456789abcdef' as ClickId,
  })
  return {
    registry,
    hub,
    launcher,
    commands,
    activator,
    setRuntime: (next: Runtime) => {
      current = next
    },
  }
}

function attachPage(registry: PageRegistry, runtime: Runtime = 'web', stale = false): void {
  registry.attach(pageId, runtime === 'desktop')
  registry.report(
    pageId,
    { seq: 1, focused: true, visibility: 'visible', sessionId: 'session-a', path: '/', runtime },
    runtime === 'desktop',
  )
  if (stale) {
    // A page whose last report is older than the idle window is unusable.
    const store = (registry as unknown as { pages: Map<string, { lastSeenMs: number }> }).pages
    const page = store.get(pageId)
    if (page !== undefined) page.lastSeenMs = NOW - 11 * 60 * 1000
  }
}

const session = { kind: 'session', sessionId: 'session-a' } as const
const entry: ClickEntry = 'protocol'

describe('createActivator', () => {
  it('withdraws only the older native selection when a page click joins a restore', async () => {
    const slow = Promise.withResolvers<{ ok: true }>()
    const raiseWindow = vi.fn((_eligible: () => boolean) => slow.promise)
    const test = setup('desktop', { raiseWindow })
    attachPage(test.registry, 'desktop')
    const pending = test.activator.activate(session, entry)
    const eligible = raiseWindow.mock.calls[0]?.[0]
    expect(eligible?.()).toBe(true)
    test.activator.cancelPending()
    expect(eligible?.()).toBe(false)
    slow.resolve({ ok: true })
    expect((await pending).kind).toBe('focused')
    expect(test.hub.sendNavigate).not.toHaveBeenCalled()
    expect((await test.activator.activate(session, entry)).kind).toBe('delivered')
    expect(test.hub.sendNavigate).toHaveBeenCalledOnce()
  })

  it('cancels a pending Desktop selection when a newer click opens a URL', async () => {
    const test = setup('desktop')
    attachPage(test.registry, 'desktop')
    const slow = Promise.withResolvers<{ ok: true }>()
    test.launcher.open.mockReturnValueOnce(slow.promise)
    const first = test.activator.activate(session, entry)
    await test.activator.activate({ kind: 'url', url: 'https://example.com/' }, entry)
    slow.resolve({ ok: true })
    expect((await first).kind).toBe('focused')
    expect(test.hub.sendNavigate).not.toHaveBeenCalled()
  })

  it('ignores a none target without launching anything', async () => {
    const test = setup()
    const outcome = await test.activator.activate({ kind: 'none' }, entry)
    expect(outcome.kind).toBe('ignored')
    expect(test.launcher.open).not.toHaveBeenCalled()
  })

  it('opens a credential-free deep link when no page is attached', async () => {
    const test = setup()
    const outcome = await test.activator.activate(session, entry)
    expect(outcome.kind).toBe('opened')
    if (outcome.kind === 'opened') {
      expect(outcome.url).toBe(`${ORIGIN}/#dsh-notify=session%3Asession-a`)
    }
    expect(test.launcher.open).toHaveBeenCalledTimes(1)
  })

  it('preserves the ChatGPT subpage in native Web activation', async () => {
    const test = setup()
    const target = { kind: 'page', page: 'dsh-chatgpt-sub' } as const
    expect(await test.activator.activate(target, entry)).toMatchObject({ kind: 'opened' })
    expect(test.launcher.open).toHaveBeenCalledExactlyOnceWith(
      `${ORIGIN}/#dsh-notify=page%3Adsh-chatgpt-sub`,
    )
  })

  it('never issues a navigate command to an attached web browser', async () => {
    const test = setup()
    attachPage(test.registry)
    const outcome = await test.activator.activate(session, entry)
    expect(outcome.kind).toBe('opened')
    expect(test.launcher.open).toHaveBeenCalledWith(`${ORIGIN}/#dsh-notify=session%3Asession-a`)
    expect(test.commands).toHaveLength(0)
  })

  it('opens an external url target even when a page is attached', async () => {
    const test = setup()
    attachPage(test.registry)
    const outcome = await test.activator.activate(
      { kind: 'url', url: 'https://example.com/' },
      entry,
    )
    expect(outcome.kind).toBe('opened')
    expect(test.launcher.open).toHaveBeenCalledWith('https://example.com/')
    expect(test.hub.sendNavigate).not.toHaveBeenCalled()
  })

  it('waits for a desktop even with unconfirmed focus and never certifies it from delivery', async () => {
    const test = setup('desktop', {
      raiseWindow: async () => ({ ok: false, reason: 'foreground-unconfirmed' }),
      waitForDesktop: async () => attachPage(test.registry, 'desktop'),
    })
    expect(await test.activator.activate(session, entry)).toMatchObject({
      kind: 'delivered',
      focused: false,
    })
    expect(test.hub.sendNavigate).toHaveBeenCalledOnce()
    expect(test.launcher.open).not.toHaveBeenCalled()
  })

  it('keeps a click spent if foreground was not confirmed and the renderer stayed offline', async () => {
    const test = setup('desktop', {
      raiseWindow: async () => ({ ok: false, reason: 'foreground-unconfirmed' }),
    })
    expect(await test.activator.activate(session, entry)).toMatchObject({
      kind: 'failed',
      effective: true,
    })
    expect(test.hub.sendNavigate).not.toHaveBeenCalled()
  })

  it('raises the desktop shell before delivering', async () => {
    const test = setup('desktop')
    attachPage(test.registry, 'desktop')
    const outcome = await test.activator.activate(session, entry)
    expect(outcome).toMatchObject({ kind: 'delivered', focused: true })
    expect(test.launcher.open).toHaveBeenCalledWith('dsh://open')
    expect(test.hub.sendNavigate).toHaveBeenCalledTimes(1)
  })

  it('does not reuse a desktop identity after a stream replacement during raise', async () => {
    const test = setup('desktop')
    attachPage(test.registry, 'desktop')
    const pending = test.activator.activate(session, entry)
    test.registry.detach(pageId)
    test.registry.attach(pageId, true, 1)
    expect((await pending).kind).toBe('focused')
    expect(test.hub.sendNavigate).not.toHaveBeenCalled()
    expect(test.registry.hasAttachedDesktopPage()).toBe(false)
    expect(test.registry.nativeDesktopPages()).toEqual([])
  })

  it('uses a fresh renderer that reported during the raise, not a stale page id', async () => {
    const test = setup('desktop')
    const pending = test.activator.activate(session, entry)
    attachPage(test.registry, 'desktop')
    expect((await pending).kind).toBe('delivered')
    expect(test.commands).toMatchObject([{ target: session }])
    expect(test.launcher.open).toHaveBeenCalledOnce()
  })

  it('never navigates a replacement remote stream or an older concurrent click', async () => {
    const test = setup('desktop')
    attachPage(test.registry, 'desktop')
    const slow = Promise.withResolvers<{ ok: true }>()
    test.launcher.open.mockReturnValueOnce(slow.promise)
    const first = test.activator.activate(session, entry)
    const latest = { ...session, sessionId: 'latest' }
    await test.activator.activate(latest, entry)
    slow.resolve({ ok: true })
    await first
    expect(test.commands).toMatchObject([{ target: latest }])
    const next = test.activator.activate(session, entry)
    test.registry.attach(pageId, false)
    await next
    expect(test.commands).toHaveLength(1)
  })

  it('raises the window only when the desktop has no page to deliver to', async () => {
    const test = setup('desktop')
    const outcome = await test.activator.activate(session, entry)
    expect(outcome.kind).toBe('focused')
    expect(test.launcher.open).toHaveBeenCalledTimes(1)
    expect(test.launcher.open).toHaveBeenCalledWith('dsh://open')
    expect(test.hub.sendNavigate).not.toHaveBeenCalled()
  })

  it('raises Desktop without navigating an attached web browser', async () => {
    const test = setup('desktop')
    attachPage(test.registry)
    const outcome = await test.activator.activate(session, entry)
    expect(outcome.kind).toBe('focused')
    expect(test.launcher.open).toHaveBeenCalledWith('dsh://open')
    expect(test.hub.sendNavigate).not.toHaveBeenCalled()
  })

  it('marks a desktop failure after raising the window as effective', async () => {
    const test = setup('desktop')
    attachPage(test.registry, 'desktop')
    ;(test.hub.sendNavigate as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false)
    const outcome = await test.activator.activate(session, entry)
    expect(outcome).toEqual({
      kind: 'failed',
      clickId: 'c_0123456789abcdef',
      reason: 'not-ready',
      effective: true,
    })
    expect(test.launcher.open).toHaveBeenCalledWith('dsh://open')
  })

  it('can still navigate an idle local Desktop renderer with a live stream', async () => {
    const test = setup('desktop')
    attachPage(test.registry, 'desktop', true)
    const outcome = await test.activator.activate(session, entry)
    expect(outcome.kind).toBe('delivered')
    expect(test.hub.sendNavigate).toHaveBeenCalledTimes(1)
    expect(test.launcher.open).toHaveBeenCalledWith('dsh://open')
  })

  it.each(['timeout', 'exit'] as const)(
    'marks a launch failure with %s as possibly effective',
    async (reason) => {
      const test = setup()
      test.launcher.open.mockResolvedValueOnce({ ok: false, reason })
      const outcome = await test.activator.activate(
        { kind: 'url', url: 'https://example.com/' },
        entry,
      )
      expect(outcome).toMatchObject({ kind: 'failed', reason: 'open-failed', effective: true })
    },
  )

  it('marks a launch that never started as ineffective', async () => {
    const test = setup()
    test.launcher.open.mockResolvedValueOnce({ ok: false, reason: 'spawn-failed' })
    const outcome = await test.activator.activate(
      { kind: 'url', url: 'https://example.com/' },
      entry,
    )
    expect(outcome).toMatchObject({ kind: 'failed', reason: 'open-failed', effective: false })
  })

  it('treats an uncertain desktop raise as effective when navigation cannot be delivered', async () => {
    const test = setup('desktop')
    attachPage(test.registry, 'desktop')
    ;(test.hub.sendNavigate as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false)
    test.launcher.open.mockResolvedValueOnce({ ok: false, reason: 'timeout' })
    const outcome = await test.activator.activate(session, entry)
    expect(outcome).toMatchObject({ kind: 'failed', reason: 'not-ready', effective: true })
  })

  it('lets the caller retry when the desktop raise never started and navigation failed', async () => {
    const test = setup('desktop')
    attachPage(test.registry, 'desktop')
    ;(test.hub.sendNavigate as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false)
    test.launcher.open.mockResolvedValueOnce({ ok: false, reason: 'spawn-failed' })
    const outcome = await test.activator.activate(session, entry)
    expect(outcome).toMatchObject({ kind: 'failed', reason: 'not-ready', effective: false })
  })
})
