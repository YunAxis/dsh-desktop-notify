// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import { buildChatGptReloginNotice } from '../../src/domain/notification.ts'
import type { NotificationBackend } from '../../src/host/native/backend.ts'
import { createNotifier, type NativePort } from '../../src/host/notifier.ts'
import { SseHub } from '../../src/host/sse-channel.ts'
import { LIMITS, type Runtime } from '../../src/shared/contract.ts'
import { makePageId } from '../../src/shared/ids.ts'
import { normalizeKindSettings } from '../../src/shared/kinds.ts'
import { FakeResponse } from './fake-http.ts'

import {
  attach,
  config,
  deepLink,
  intent,
  linkedStartup,
  logger,
  NOW,
  ORIGIN,
  pageId,
  setup,
} from './notifier-fixture.ts'

describe('browser deliveries queued behind a slow stream', () => {
  function blocked() {
    const test = setup()
    const hub = new SseHub()
    const res = new FakeResponse()
    vi.spyOn(res, 'write').mockReturnValueOnce(false)
    hub.open(pageId, res.asResponse())
    test.hub.sendDelivery.mockImplementation(hub.sendDelivery.bind(hub))
    test.registry.attach(pageId, true)
    const report = {
      seq: 1,
      focused: false,
      visibility: 'visible',
      sessionId: 'session-a',
      path: '/',
      runtime: 'web',
      receiverId: 'original',
    } as const
    test.registry.report(pageId, report, true)
    return { ...test, res, report, stream: hub }
  }

  it('reports a browser delivery only when the queued frame is written', async () => {
    const test = blocked()
    try {
      expect(await test.notifier.notify(intent)).toEqual({ lane: 'browser', delivered: true })
      expect(test.delivered).not.toHaveBeenCalled()
      test.res.emit('drain')
      expect(test.delivered).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^d_[0-9a-f]{16}$/),
        { pageId, targetKind: 'session' },
      )
      expect(test.res.body).toContain(test.delivered.mock.calls[0]?.[0])
    } finally {
      test.stream.closeAll('shutdown')
    }
  })

  it.each([
    'browser',
    'permission',
    'opt-out',
    'receiver',
    'access',
    'kind',
    'focus',
    'expired',
    'disposed',
  ])('discards a waiting delivery when %s changes before drain', async (gate) => {
    const test = blocked()
    try {
      expect(await test.notifier.notify(intent)).toEqual({ lane: 'browser', delivered: true })
      if (gate === 'browser') test.settings.browser = false
      if (gate === 'kind')
        test.settings.kindSettings = normalizeKindSettings([{ kind: intent.kind, enabled: false }])
      if (gate === 'disposed') test.dispose()
      test.registry.report(
        pageId,
        {
          ...test.report,
          seq: 2,
          permission: gate === 'permission' ? 'denied' : 'granted',
          browserEnabled: gate !== 'opt-out',
          receiverId: gate === 'receiver' ? 'other' : test.report.receiverId,
        },
        gate !== 'access',
      )
      if (gate === 'focus') {
        const sibling = makePageId(() => 0x34 / 256)
        test.registry.attach(sibling, true)
        test.registry.report(sibling, { ...test.report, focused: true }, true)
      }
      if (gate === 'expired') test.advance(LIMITS.pageIdleMs + 1)
      test.res.emit('drain')
      expect(test.res.body).not.toContain('event: deliver')
      expect(test.delivered).not.toHaveBeenCalled()
      expect(test.stream.dropped).toBe(1)
      expect(test.ensureAvailable).not.toHaveBeenCalled()
      expect(test.backend.show).not.toHaveBeenCalled()
    } finally {
      test.stream.closeAll('shutdown')
    }
  })

  it('removes optional details when integration access changes before drain', async () => {
    const test = blocked()
    try {
      await test.notifier.notify(linkedStartup)
      test.settings.activeIntegrations = false
      test.res.emit('drain')
      expect(test.res.body).toContain(linkedStartup.unlinkedBody)
      expect(test.res.body).not.toContain('mcp')
      expect(test.res.body).not.toContain('unlinkedBody')
    } finally {
      test.stream.closeAll('shutdown')
    }
  })

  it('rechecks each pending source without losing permitted frames after a heartbeat', async () => {
    const test = blocked()
    try {
      test.notifier.enqueue(
        { ...intent, kind: 'external', title: 'external' },
        { skipKindSetting: true },
      )
      await test.notifier.notify(buildChatGptReloginNotice())
      await test.notifier.notify(intent)
      test.settings.api = false
      test.settings.activeIntegrations = false
      test.registry.report(pageId, { ...test.report, seq: 2, beat: true }, true)
      test.res.emit('drain')
      expect(test.res.body.match(/event: deliver/g)).toHaveLength(1)
      expect(test.res.body).toContain(intent.title)
      expect(test.delivered).toHaveBeenCalledOnce()
      expect(test.stream.dropped).toBe(2)
    } finally {
      test.stream.closeAll('shutdown')
    }
  })
})

describe('durable Windows desktop delivery', () => {
  function local(runtime: Runtime = 'desktop', native = true, focused = false) {
    const desktop = {
      issue: vi.fn(async (): Promise<string | null> => 'a'.repeat(64)),
      discard: vi.fn(async () => undefined),
    }
    const test = setup(runtime, { native }, null, logger, desktop)
    test.registry.attach(pageId, true)
    test.registry.report(
      pageId,
      { seq: 1, focused, visibility: 'visible', sessionId: 'session-a', path: '/', runtime },
      true,
    )
    return { ...test, desktop }
  }

  it('promotes only a selected local desktop session to one durable toast', async () => {
    const t = local()
    expect(await t.notifier.notify(intent)).toEqual({ lane: 'native', delivered: true })
    expect(t.desktop.issue).toHaveBeenCalledWith(intent.target)
    expect(t.backend.show).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ desktopTicket: 'a'.repeat(64), activationUrl: null }),
      expect.any(Function),
    )
    expect(t.hub.sendDelivery).not.toHaveBeenCalled()
    expect(t.ensureAvailable).not.toHaveBeenCalled()
    expect(t.metrics.snapshot().native).toBe(1)
  })

  it('uses the eligible Desktop page when Windows reports native alerts disabled', async () => {
    const t = local()
    t.backend.desktopAlertsDisabled = () => true
    expect(await t.notifier.notify(intent)).toEqual({ lane: 'browser', delivered: true })
    expect(t.hub.sendDelivery).toHaveBeenCalledTimes(1)
    expect(t.desktop.issue).not.toHaveBeenCalled()
    expect(t.backend.show).not.toHaveBeenCalled()
  })

  it('rechecks the Windows setting after registration and before attempting a toast', async () => {
    const t = local()
    let disabled = false
    t.backend.desktopAlertsDisabled = () => disabled
    t.desktop.issue.mockImplementationOnce(async () => {
      disabled = true
      return 'b'.repeat(64)
    })
    expect(await t.notifier.notify(intent)).toEqual({ lane: 'browser', delivered: true })
    expect(t.desktop.discard).toHaveBeenCalledExactlyOnceWith('b'.repeat(64))
    expect(t.backend.show).not.toHaveBeenCalled()
    expect(t.hub.sendDelivery).toHaveBeenCalledTimes(1)
  })

  it('retains the selected browser lane if registration or ticket storage failed before show', async () => {
    const t = local()
    t.desktop.issue.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('storage'))
    for (let i = 0; i < 2; i++)
      expect(await t.notifier.notify(intent)).toEqual({ lane: 'browser', delivered: true })
    expect(t.hub.sendDelivery).toHaveBeenCalledTimes(2)
    expect(t.backend.show).not.toHaveBeenCalled()
  })

  it('does not promote muted, remote, web, disabled-native or non-session deliveries', async () => {
    const remote = local()
    remote.fallbackBlocked.mockReturnValue(true)
    for (const t of [local('web'), local('desktop', false), local('desktop', true, true), remote]) {
      expect((await t.notifier.notify(intent)).lane).not.toBe('native')
      expect(t.desktop.issue).not.toHaveBeenCalled()
    }
    const t = local()
    expect((await t.notifier.notify({ ...intent, target: { kind: 'none' } })).lane).toBe('browser')
    expect(t.desktop.issue).not.toHaveBeenCalled()
  })

  it('rechecks local scope after preparation and never duplicates an uncertain show', async () => {
    const t = local()
    t.desktop.issue.mockImplementationOnce(async () => {
      t.fallbackBlocked.mockReturnValue(true)
      return 'a'.repeat(64)
    })
    await t.notifier.notify(intent)
    expect(t.backend.show).not.toHaveBeenCalled()
    expect(t.desktop.discard).toHaveBeenCalledWith('a'.repeat(64))
    const other = local()
    other.backend.show.mockResolvedValueOnce({ ok: false, reason: 'toast-timeout' })
    expect((await other.notifier.notify(intent)).delivered).toBe(false)
    expect(other.hub.sendDelivery).not.toHaveBeenCalled()
    expect(other.desktop.discard).not.toHaveBeenCalled()
  })

  it('also queues a durable click when no page is connected', async () => {
    const t = local()
    t.registry.detach(pageId)
    expect(t.notifier.enqueue(intent)).toMatchObject({ queued: true, lane: 'native' })
    await vi.waitFor(() =>
      expect(t.backend.show).toHaveBeenCalledWith(
        expect.objectContaining({ desktopTicket: 'a'.repeat(64) }),
        expect.any(Function),
      ),
    )
  })
})

describe('createNotifier', () => {
  it('gates MCP failures on active integrations, not API access, startup or focus', async () => {
    const test = setup('web', {
      api: false,
      silence: 'tab',
      kindSettings: normalizeKindSettings([{ kind: 'startup', enabled: false }]),
    })
    attach(test.registry, 'session-a')
    const notice = {
      ...intent,
      kind: 'mcp-failure',
      target: { kind: 'page', page: 'plugins' },
    } as const
    expect(await test.notifier.notify(notice)).toEqual({ lane: 'browser', delivered: true })
    test.settings.activeIntegrations = false
    expect(await test.notifier.notify(notice, { skipKindSetting: true })).toMatchObject({
      reason: 'kind-disabled',
    })
    expect(test.hub.send).toHaveBeenCalledOnce()
  })

  it('delivers the relogin integration regardless of focus and external API settings', async () => {
    const test = setup('web', { api: false, silence: 'tab' })
    attach(test.registry, 'session-a')
    expect(await test.notifier.notify(buildChatGptReloginNotice(), { silence: 'tab' })).toEqual({
      lane: 'browser',
      delivered: true,
    })
    expect(test.hub.send).toHaveBeenCalledOnce()
  })

  it('keeps the relogin integration off even when the external API is on', async () => {
    const test = setup('web', { api: true, activeIntegrations: false })
    attach(test.registry, 'session-a')
    expect(
      await test.notifier.notify(buildChatGptReloginNotice(), { skipKindSetting: true }),
    ).toMatchObject({
      lane: 'silent',
      delivered: false,
      reason: 'kind-disabled',
    })
    expect(test.hub.send).not.toHaveBeenCalled()
  })

  it('uses the native lane when no page is attached', async () => {
    const test = setup()
    const outcome = await test.notifier.notify(intent)
    expect(outcome).toEqual({ lane: 'native', delivered: true })
    expect(test.hub.send).not.toHaveBeenCalled()
    expect(test.backend.show).toHaveBeenCalledTimes(1)
    const item = test.backend.show.mock.calls[0]?.[0] as {
      activationUrl: string
      tag: string
      targetKind: string
    }
    expect(item.activationUrl).toBe(
      `${ORIGIN}/dnotify/activate?t=${encodeURIComponent(test.token.issue(intent.target, undefined, 'windows-web'))}`,
    )
    expect(item.tag).toMatch(/^ddn:d_[0-9a-f]{16}$/)
    expect(item.targetKind).toBe('session')
    expect(test.metrics.snapshot()).toMatchObject({ deliveries: 1, native: 1, browser: 0 })
  })

  it.each([false, true])(
    'never takes a failed remote browser to native (mixed: %s)',
    async (mixed) => {
      const test = setup()
      const issue = vi.spyOn(test.token, 'issue')
      const remoteId = makePageId(() => 0x34 / 256)
      if (mixed) {
        attach(test.registry, 'session-b', false)
        test.registry.report(
          pageId,
          {
            seq: 2,
            focused: false,
            visibility: 'hidden',
            sessionId: 'session-b',
            path: '/',
            runtime: 'web',
            permission: 'denied',
          },
          true,
        )
      }
      const remote = {
        seq: 1,
        focused: false,
        visibility: 'hidden',
        sessionId: 'session-a',
        path: '/',
        runtime: 'web',
      } as const
      test.registry.attach(remoteId, false)
      test.registry.report(remoteId, remote)
      expect(await test.notifier.notify(intent)).toEqual({ lane: 'browser', delivered: true })
      expect(test.hub.send).toHaveBeenCalledExactlyOnceWith(remoteId, expect.any(Object))
      test.registry.report(remoteId, { ...remote, seq: 2, browserReady: false })
      const blocked = { lane: 'browser', delivered: false, reason: 'remote-native-blocked' }
      expect(await test.notifier.notify(intent)).toEqual(blocked)
      test.registry.detach(remoteId)
      test.advance(LIMITS.pageIdleMs + 1)
      expect(test.registry.prune()).toBe(1)
      expect(test.notifier.enqueue(intent)).toEqual({ ...blocked, queued: false })
      expect(test.ensureAvailable).not.toHaveBeenCalled()
      expect(issue).not.toHaveBeenCalled()
      expect(test.backend.show).not.toHaveBeenCalled()
      expect(test.hub.send).toHaveBeenCalledOnce()
    },
  )

  it('does not assume a deployment is local just because there are no pages', async () => {
    const test = setup()
    const issue = vi.spyOn(test.token, 'issue')
    test.fallbackBlocked.mockReturnValue(true)
    expect(await test.notifier.notify(intent)).toEqual({
      lane: 'browser',
      delivered: false,
      reason: 'remote-native-blocked',
    })
    expect(test.ensureAvailable).not.toHaveBeenCalled()
    expect(issue).not.toHaveBeenCalled()
    expect(test.backend.show).not.toHaveBeenCalled()
  })

  it('drops linked details but keeps the base brief when integrations stop during a native probe', async () => {
    const test = setup()
    const sent = test.notifier.notify(linkedStartup)
    test.settings.activeIntegrations = false
    expect(await sent).toEqual({ lane: 'native', delivered: true })
    expect(test.backend.show.mock.calls[0]?.[0]).toMatchObject({ body: linkedStartup.unlinkedBody })
    expect(test.backend.show.mock.calls[0]?.[0]).not.toHaveProperty('unlinkedBody')
  })

  it('uses only the base brief on a page selected after the desktop probe loses actions', async () => {
    const test = desktopWithActions()
    const sent = test.notifier.notify(linkedStartup)
    test.click.mockReturnValue('unsupported')
    test.settings.activeIntegrations = false
    expect(await sent).toEqual({ lane: 'browser', delivered: true })
    expect(test.hub.send.mock.calls[0]?.[1]).toMatchObject({ body: linkedStartup.unlinkedBody })
    expect(test.backend.show).not.toHaveBeenCalled()
  })

  it('silences a native-only notification if its desktop session gained focus during probing', async () => {
    const test = setup('desktop', { browser: false })
    const issue = vi.spyOn(test.token, 'issue')
    const pending = test.notifier.notify(intent)
    test.registry.attach(pageId, true)
    test.registry.report(
      pageId,
      {
        seq: 1,
        focused: true,
        visibility: 'visible',
        sessionId: 'session-a',
        path: '/',
        runtime: 'desktop',
      },
      true,
    )
    expect(await pending).toEqual({ lane: 'silent', delivered: false, reason: 'watching-session' })
    expect(issue).not.toHaveBeenCalled()
    expect(test.backend.show).not.toHaveBeenCalled()
    expect(test.hub.send).not.toHaveBeenCalled()
  })

  it('rechecks the boundary after waiting for the native backend probe', async () => {
    const test = setup()
    const availability = Promise.withResolvers<Awaited<ReturnType<NativePort['ensureAvailable']>>>()
    test.ensureAvailable.mockReturnValue(availability.promise)
    const pending = test.notifier.notify(intent)
    test.registry.attach(pageId, false)
    availability.resolve({ ok: true })
    expect(await pending).toEqual({
      lane: 'native',
      delivered: false,
      reason: 'remote-native-blocked',
    })
    expect(test.backend.show).not.toHaveBeenCalled()
  })

  it('honors a native switch turned off while the backend probe is pending', async () => {
    const test = setup()
    const availability = Promise.withResolvers<Awaited<ReturnType<NativePort['ensureAvailable']>>>()
    test.ensureAvailable.mockReturnValue(availability.promise)
    const pending = test.notifier.notify(intent)
    test.setNative(false)
    availability.resolve({ ok: true })
    expect(await pending).toEqual({ lane: 'native', delivered: false, reason: 'native-disabled' })
    expect(test.backend.show).not.toHaveBeenCalled()
  })

  it.each(['kind', 'integration', 'mcp', 'dispose'])(
    'cancels a pending native delivery on %s shutdown',
    async (gate) => {
      const test = setup()
      const mcp = { ...intent, kind: 'mcp-failure' } as const
      const pending = test.notifier.notify(
        gate === 'integration' ? buildChatGptReloginNotice() : gate === 'mcp' ? mcp : intent,
      )
      if (gate === 'integration' || gate === 'mcp') test.settings.activeIntegrations = false
      else if (gate === 'dispose') test.dispose()
      else
        test.settings.kindSettings = normalizeKindSettings([{ kind: intent.kind, enabled: false }])
      expect(await pending).toEqual({
        lane: 'native',
        delivered: false,
        reason: gate === 'dispose' ? 'unloaded' : 'kind-disabled',
      })
      expect(test.backend.show).not.toHaveBeenCalled()
      expect(test.metrics.snapshot().dropped).toBe(1)
    },
  )

  it('does not admit new deliveries during disposal', async () => {
    const test = setup()
    test.dispose()
    expect(test.notifier.enqueue(intent)).toMatchObject({ queued: false, reason: 'unloaded' })
    expect(test.ensureAvailable).not.toHaveBeenCalled()
  })

  it('honors the API switch after accepting a native push', async () => {
    const test = setup()
    const external = { ...intent, kind: 'external' } as const
    const options = { skipKindSetting: true }
    expect(test.notifier.enqueue(external, options).queued).toBe(true)
    test.settings.api = false
    await Promise.resolve()
    expect(test.backend.show).not.toHaveBeenCalled()
    test.settings.api = true
    expect(await test.notifier.notify(external, options)).toEqual({
      lane: 'native',
      delivered: true,
    })
  })

  it('forwards the logo path to the native backend', async () => {
    const test = setup('web', {}, '/assets/deepseek-whale.png')
    await test.notifier.notify(intent)
    const item = test.backend.show.mock.calls[0]?.[0] as { iconPath: string | null }
    expect(item.iconPath).toBe('/assets/deepseek-whale.png')
  })

  it('uses the browser lane without checking native topology', async () => {
    const test = setup()
    attach(test.registry, 'session-b')
    const outcome = await test.notifier.notify(intent)
    expect(outcome).toEqual({ lane: 'browser', delivered: true })
    expect(test.fallbackBlocked).not.toHaveBeenCalled()
    expect(test.backend.show).not.toHaveBeenCalled()
    const delivery = test.hub.send.mock.calls[0]?.[1] as { target: unknown; title: string }
    expect(delivery.target).toEqual(intent.target)
    expect(delivery.title).toBe(intent.title)
    expect(test.metrics.snapshot()).toMatchObject({ deliveries: 1, browser: 1, native: 0 })
  })

  it('silences the session the user is watching', async () => {
    const test = setup()
    attach(test.registry, 'session-a')
    const outcome = await test.notifier.notify(intent)
    expect(outcome).toEqual({ lane: 'silent', delivered: false, reason: 'watching-session' })
    expect(test.fallbackBlocked).not.toHaveBeenCalled()
    expect(test.hub.send).not.toHaveBeenCalled()
    expect(test.backend.show).not.toHaveBeenCalled()
    expect(test.metrics.snapshot().deliveries).toBe(0)
  })

  it('uses the browser lane on desktop when a page is attached', async () => {
    const test = setup('desktop')
    attach(test.registry, 'session-b')
    const outcome = await test.notifier.notify(intent)
    expect(outcome).toEqual({ lane: 'browser', delivered: true })
    expect(test.backend.show).not.toHaveBeenCalled()
    expect(test.hub.send).toHaveBeenCalledTimes(1)
  })

  function desktopWithActions() {
    const test = setup('desktop')
    test.registry.attach(pageId, true)
    test.registry.report(
      pageId,
      {
        seq: 1,
        focused: false,
        visibility: 'hidden',
        sessionId: null,
        path: '/',
        runtime: 'desktop',
      },
      true,
    )
    const click = vi
      .fn<NonNullable<NotificationBackend['clickStatus']>>()
      .mockReturnValue('pending')
    Object.assign(test.backend, { kind: 'linux-dbus', clickStatus: click })
    return { ...test, click }
  }

  it('selects one native delivery when the local desktop gains actions on first use', async () => {
    const test = desktopWithActions()
    test.ensureAvailable.mockImplementation(async () => {
      test.click.mockReturnValue('ready')
      return { ok: true }
    })
    expect(await test.notifier.notify(intent)).toEqual({ lane: 'native', delivered: true })
    expect(test.ensureAvailable).toHaveBeenCalledOnce()
    expect(test.allocate).toHaveBeenCalledOnce()
    expect(test.backend.show).toHaveBeenCalledOnce()
    expect(test.hub.send).not.toHaveBeenCalled()
    expect(test.notifier.enqueue(intent)).toEqual({
      lane: 'native',
      delivered: false,
      queued: true,
    })
    await vi.waitFor(() => expect(test.backend.show).toHaveBeenCalledTimes(2))
  })

  it.each(['probe-failed', 'unsupported', 'remote', 'disabled', 'watching'])(
    'rechecks %s before deciding on the native desktop surface',
    async (gate) => {
      const test = desktopWithActions()
      test.ensureAvailable.mockImplementation(async () => {
        test.click.mockReturnValue(gate === 'unsupported' ? 'unsupported' : 'ready')
        if (gate === 'remote') test.fallbackBlocked.mockReturnValue(true)
        if (gate === 'disabled') test.setNative(false)
        if (gate === 'watching')
          test.registry.report(
            pageId,
            {
              seq: 2,
              focused: true,
              visibility: 'visible',
              sessionId: 'session-a',
              path: '/',
              runtime: 'desktop',
            },
            true,
          )
        return gate === 'probe-failed' ? { ok: false, reason: 'probe-failed' } : { ok: true }
      })
      const result = await test.notifier.notify(intent)
      expect(test.ensureAvailable).toHaveBeenCalledOnce()
      expect(result.lane).toBe(gate === 'watching' ? 'silent' : 'browser')
      expect(test.hub.send).toHaveBeenCalledTimes(gate === 'watching' ? 0 : 1)
      expect(test.backend.show).not.toHaveBeenCalled()
    },
  )

  it('never transfers an attempted native desktop display to a page', async () => {
    const test = desktopWithActions()
    test.click.mockReturnValue('ready')
    test.backend.show.mockResolvedValue({ ok: false, reason: 'stale-session' })
    expect(await test.notifier.notify(intent)).toMatchObject({ lane: 'native', delivered: false })
    expect(test.hub.send).not.toHaveBeenCalled()
  })

  it.each(['unsupported', 'remote', 'windows', 'macos'])(
    'uses only the selected page without probing for %s',
    async (reason) => {
      const test = desktopWithActions()
      if (reason === 'unsupported') test.click.mockReturnValue('unsupported')
      if (reason === 'remote') test.fallbackBlocked.mockReturnValue(true)
      if (reason === 'windows')
        Object.assign(test.backend, { kind: 'win32-toast', clickStatus: () => 'ready' })
      if (reason === 'macos')
        Object.assign(test.backend, { kind: 'macos-osascript', clickStatus: () => 'unsupported' })
      expect(await test.notifier.notify(intent)).toEqual({ lane: 'browser', delivered: true })
      expect(test.ensureAvailable).not.toHaveBeenCalled()
      expect(test.backend.show).not.toHaveBeenCalled()
    },
  )

  it('does not issue a native activation for a non-clickable target', async () => {
    const test = setup()
    await test.notifier.notify({ ...intent, target: { kind: 'none' } })
    const item = test.backend.show.mock.calls[0]?.[0] as { activationUrl: string | null }
    expect(item.activationUrl).toBeNull()
  })

  it('uses dsh://open for a Windows toast on desktop without a page', async () => {
    const test = setup('desktop')
    await test.notifier.notify(intent)
    expect(test.backend.show).toHaveBeenCalledTimes(1)
    const item = test.backend.show.mock.calls[0]?.[0] as { activationUrl: string }
    expect(item.activationUrl).toBe('dsh://open')
  })

  it('shows without a launch when the desktop entrance is missing', async () => {
    const test = setup('desktop')
    ;(test.backend as NotificationBackend & { launchStatus: () => 'unavailable' }).launchStatus =
      () => 'unavailable'
    const outcome = await test.notifier.notify(intent)
    expect(outcome).toEqual({ lane: 'native', delivered: true })
    const item = test.backend.show.mock.calls[0]?.[0] as { activationUrl: string | null }
    expect(item.activationUrl).toBeNull()
  })

  it('avoids signing click capabilities until the probe and the live gates succeed', async () => {
    const test = setup()
    const issue = vi.spyOn(test.token, 'issue')
    const pending = test.notifier.notify(intent)
    test.setNative(false)
    await pending
    expect(issue).not.toHaveBeenCalled()
  })

  it.each(['linux-dbus', 'macos-osascript'])(
    'never signs a capability for display-only %s',
    async (kind) => {
      const test = setup('desktop')
      Object.assign(test.backend, { kind, clickStatus: () => 'unsupported' })
      const issue = vi.spyOn(test.token, 'issue')
      expect(await test.notifier.notify(intent)).toEqual({ lane: 'native', delivered: true })
      expect(issue).not.toHaveBeenCalled()
      expect(test.backend.show).toHaveBeenCalledWith(
        expect.objectContaining({ activationUrl: null }),
        expect.any(Function),
      )
    },
  )

  it('drops a launch target discovered missing during the first probe', async () => {
    const test = setup('desktop')
    let launch: 'unknown' | 'unavailable' = 'unknown'
    ;(
      test.backend as NotificationBackend & { launchStatus: () => 'unknown' | 'unavailable' }
    ).launchStatus = () => launch
    const notifier = createNotifier({
      registry: test.registry,
      hub: test.hub,
      token: test.token,
      deepLink,
      metrics: test.metrics,
      native: {
        ...test.native,
        ensureAvailable: async () => {
          launch = 'unavailable'
          return { ok: true }
        },
      },
      config,
      now: () => NOW,
      log: logger,
      runtime: () => 'desktop',
      origin: () => ORIGIN,
    })
    const outcome = await notifier.notify(intent)
    expect(outcome).toEqual({ lane: 'native', delivered: true })
    const item = test.backend.show.mock.calls[0]?.[0] as { activationUrl: string | null }
    expect(item.activationUrl).toBeNull()
  })

  it('drops a failed browser write instead of falling back to native', async () => {
    const test = setup()
    attach(test.registry, 'session-b')
    test.hub.send.mockReturnValue(false)
    const outcome = await test.notifier.notify(intent)
    expect(outcome).toEqual({ lane: 'browser', delivered: false, reason: 'page-gone' })
    expect(test.backend.show).not.toHaveBeenCalled()
    expect(test.metrics.snapshot().dropped).toBe(1)
  })

  it('distinguishes a full browser queue and an oversized frame from a vanished page', async () => {
    const test = setup()
    attach(test.registry, 'session-b')
    test.hub.sendDelivery.mockReturnValue('backpressure')
    expect(await test.notifier.notify(intent)).toEqual({
      lane: 'browser',
      delivered: false,
      reason: 'page-busy',
    })
    test.hub.sendDelivery.mockReturnValue('too-large')
    expect(await test.notifier.notify(intent)).toEqual({
      lane: 'browser',
      delivered: false,
      reason: 'payload-too-large',
    })
    expect(test.metrics.snapshot().dropped).toBe(2)
    expect(test.backend.show).not.toHaveBeenCalled()
  })

  it('reports a native failure without throwing', async () => {
    const test = setup()
    test.backend.show.mockResolvedValue({ ok: false, reason: 'registration-failed' })
    const outcome = await test.notifier.notify(intent)
    expect(outcome).toEqual({ lane: 'native', delivered: false, reason: 'registration-failed' })
    expect(test.metrics.snapshot().dropped).toBe(1)
  })

  it('honors a disabled notification kind before choosing a lane', async () => {
    const test = setup('web', {
      kindSettings: normalizeKindSettings([{ kind: 'turn-end', enabled: false }]),
    })
    attach(test.registry, 'session-b')
    const outcome = await test.notifier.notify(intent)
    expect(outcome).toEqual({ lane: 'silent', delivered: false, reason: 'kind-disabled' })
    expect(test.hub.send).not.toHaveBeenCalled()
    expect(test.backend.show).not.toHaveBeenCalled()
    expect(test.metrics.snapshot().dropped).toBe(0)
  })

  it('uses the kind silence even when the global default would silence', async () => {
    const test = setup('web', {
      silence: 'session',
      kindSettings: normalizeKindSettings([{ kind: 'turn-end', silence: 'never' }]),
    })
    attach(test.registry, 'session-a')
    const outcome = await test.notifier.notify(intent)
    expect(outcome).toEqual({ lane: 'browser', delivered: true })
    expect(test.hub.send).toHaveBeenCalledTimes(1)
  })

  it('uses the native lane when browser notifications are disabled', async () => {
    const test = setup('web', { browser: false })
    attach(test.registry, 'session-b')
    const outcome = await test.notifier.notify(intent)
    expect(outcome).toEqual({ lane: 'native', delivered: true })
    expect(test.hub.send).not.toHaveBeenCalled()
    expect(test.backend.show).toHaveBeenCalledTimes(1)
  })

  it('drops when both browser and native channels are disabled', async () => {
    const test = setup('web', { browser: false, native: false })
    attach(test.registry, 'session-b')
    const outcome = await test.notifier.notify(intent)
    expect(outcome).toEqual({ lane: 'native', delivered: false, reason: 'native-disabled' })
    expect(test.hub.send).not.toHaveBeenCalled()
    expect(test.backend.show).not.toHaveBeenCalled()
  })

  it('honors the native toggle', async () => {
    const disabled = setup('web', { native: false })
    const outcome = await disabled.notifier.notify(intent)
    expect(outcome).toEqual({ lane: 'native', delivered: false, reason: 'native-disabled' })
    expect(disabled.backend.show).not.toHaveBeenCalled()
    expect(disabled.metrics.snapshot().dropped).toBe(1)
  })

  it('drops when no native backend is installed', async () => {
    const test = setup()
    const noBackend = createNotifier({
      registry: test.registry,
      hub: test.hub,
      token: test.token,
      deepLink,
      metrics: test.metrics,
      native: { ...test.native, backend: null },
      config,
      now: () => NOW,
      log: logger,
      runtime: () => 'web',
      origin: () => ORIGIN,
    })
    expect(await noBackend.notify(intent)).toEqual({
      lane: 'native',
      delivered: false,
      reason: 'backend-missing',
    })
  })

  it('drops a non-Windows notification when its probe never becomes available', async () => {
    const test = setup()
    const offline = createNotifier({
      registry: test.registry,
      hub: test.hub,
      token: test.token,
      deepLink,
      metrics: test.metrics,
      native: {
        ...test.native,
        backend: { ...test.backend, kind: 'linux-dbus' },
        ensureAvailable: async () => ({ ok: false, reason: 'probe-failed' }),
      },
      config,
      now: () => NOW,
      log: logger,
      runtime: () => 'web',
      origin: () => ORIGIN,
    })
    const outcome = await offline.notify(intent)
    expect(outcome).toEqual({ lane: 'native', delivered: false, reason: 'unavailable' })
    expect(test.backend.show).not.toHaveBeenCalled()
  })

  it('still attempts a Windows show when the probe reports unavailable once', async () => {
    const test = setup()
    const offline = createNotifier({
      registry: test.registry,
      hub: test.hub,
      token: test.token,
      deepLink,
      metrics: test.metrics,
      native: {
        ...test.native,
        ensureAvailable: async () => ({ ok: false, reason: 'probe-failed' }),
      },
      config,
      now: () => NOW,
      log: logger,
      runtime: () => 'web',
      origin: () => ORIGIN,
    })
    const outcome = await offline.notify(intent)
    expect(outcome).toEqual({ lane: 'native', delivered: true })
    expect(test.backend.show).toHaveBeenCalledTimes(1)
  })

  it.each([
    'notifications-disabled',
    'registration-failed',
    'helper-unavailable',
    'toast-exit',
    'toast-error',
    'toast-timeout',
  ])('does not retry a Windows show for the definitive probe reason %s', async (reason) => {
    const test = setup()
    const notifier = createNotifier({
      registry: test.registry,
      hub: test.hub,
      token: test.token,
      deepLink,
      metrics: test.metrics,
      native: { ...test.native, ensureAvailable: async () => ({ ok: false, reason }) },
      config,
      now: () => NOW,
      log: logger,
      runtime: () => 'web',
      origin: () => ORIGIN,
    })
    const outcome = await notifier.notify(intent)
    expect(outcome).toEqual({ lane: 'native', delivered: false, reason: 'unavailable' })
    expect(test.backend.show).not.toHaveBeenCalled()
  })

  it('enqueues a browser intent synchronously', () => {
    const test = setup()
    attach(test.registry, 'session-b')
    expect(test.notifier.enqueue(intent)).toEqual({
      lane: 'browser',
      delivered: true,
      queued: true,
    })
    expect(test.hub.send).toHaveBeenCalledTimes(1)
  })

  it('accepts a native intent and shows it after the call returns', async () => {
    const test = setup()
    expect(test.notifier.enqueue(intent)).toEqual({
      lane: 'native',
      delivered: false,
      queued: true,
    })
    await vi.waitFor(() => expect(test.backend.show).toHaveBeenCalledTimes(1))
  })

  it('honors a call-level silence override', () => {
    const test = setup()
    attach(test.registry, 'session-a')
    expect(test.notifier.enqueue(intent, { silence: 'never', skipKindSetting: true })).toEqual({
      lane: 'browser',
      delivered: true,
      queued: true,
    })
  })

  it('silences when any supplied session matches the focused page', () => {
    const test = setup()
    attach(test.registry, 'session-b')
    expect(test.notifier.enqueue({ ...intent, sessionIds: ['session-a', 'session-b'] })).toEqual({
      lane: 'silent',
      delivered: false,
      queued: false,
      reason: 'watching-session',
    })
  })

  it('refuses an external intent that did not use the public API path', async () => {
    const test = setup()
    expect(await test.notifier.notify({ ...intent, kind: 'external' })).toEqual({
      lane: 'silent',
      delivered: false,
      reason: 'kind-disabled',
    })
  })

  it('records why an idle page fell back to native', async () => {
    const info = vi.fn()
    const test = setup('web', {}, null, {
      debug: vi.fn(),
      info,
      warn: vi.fn(),
      error: vi.fn(),
    })
    attach(test.registry, 'session-b')
    test.advance(LIMITS.pageIdleMs + 1)
    expect(await test.notifier.notify(intent)).toEqual({ lane: 'native', delivered: true })
    // The channel switch is invisible to the user, so the reason has to be
    // readable in the ordinary (info-level) log.
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ lane: 'page-idle', kind: 'turn-end' }),
      'delivery.native',
    )
  })

  it('reports a browser delivery so acknowledgements can be validated', async () => {
    const test = setup()
    attach(test.registry, 'session-b')
    expect(await test.notifier.notify(intent)).toEqual({ lane: 'browser', delivered: true })
    expect(test.delivered).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^d_[0-9a-f]{16}$/),
      { pageId, targetKind: 'session' },
    )
  })

  it('reports no browser delivery when the page is gone', async () => {
    const test = setup()
    attach(test.registry, 'session-b')
    test.hub.sendDelivery.mockReturnValue('missing')
    expect(await test.notifier.notify(intent)).toMatchObject({ lane: 'browser', delivered: false })
    expect(test.delivered).not.toHaveBeenCalled()
  })
})
