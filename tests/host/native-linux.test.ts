// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NotificationItem } from '../../src/host/native/backend.ts'
import type { UnixBusAddress, WireValue } from '../../src/host/native/dbus-wire.ts'
import {
  createLinuxDbusBackend,
  type DbusConnector,
  type DbusTransport,
} from '../../src/host/native/linux-notify.ts'
import {
  BUS_ADDRESS,
  BUS_NAME,
  BUS_PATH,
  createHarness,
  FakeTransport,
  fakeAt,
  finishProbe,
  NEXT_NOTIFICATION_OWNER,
  NOTIFICATION_OWNER,
  NOTIFICATIONS_INTERFACE,
  NOTIFICATIONS_PATH,
  openReady,
  pumpHandshake,
  pumpMatches,
} from './dbus-transport.ts'

const ITEM: NotificationItem = {
  deliveryId: 'd_0123456789abcdef',
  title: '回复已完成',
  body: '会话 A 的本轮回复已完成。',
  tag: 'turn-end',
  activationUrl: 'ddn1.capability-token-for-tests',
  iconPath: null,
  targetKind: 'session',
  createdAtMs: 1_700_000_000_000,
}

const HINTS = new Map<string, WireValue>([['sound-name', 'message-new-instant']])

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('Linux D-Bus backend', () => {
  it('checks display eligibility after capabilities arrive and before Notify', async () => {
    const h = createHarness()
    const refresh = vi.fn((): string | null => 'outdated')
    const showing = h.backend.show(ITEM, refresh)
    const fake = await fakeAt(h, 0)
    await pumpHandshake(fake)
    expect(refresh).not.toHaveBeenCalled()
    refresh.mockReturnValue(null)
    await fake.capabilities()
    await expect(showing).resolves.toEqual({ ok: false, reason: 'delivery-withdrawn' })
    expect(fake.frames).toHaveLength(0)
    const accepted = h.backend.show(ITEM, () => 'current')
    expect((await fake.notify(42)).body[4]).toBe('current')
    await expect(accepted).resolves.toEqual({ ok: true })
  })

  it('returns false without an address and never opens a transport', async () => {
    let connects = 0
    const backend = createLinuxDbusBackend({
      address: '',
      connect: () => {
        connects += 1
        throw new Error('must not connect')
      },
    })
    await expect(backend.probe()).resolves.toBe(false)
    expect(connects).toBe(0)
    await expect(backend.show(ITEM)).resolves.toEqual({ ok: false, reason: 'no-address' })
  })

  it('returns false for an unsupported address without opening a transport', async () => {
    let connects = 0
    const backend = createLinuxDbusBackend({
      address: 'tcp:host=127.0.0.1,port=1234',
      connect: () => {
        connects += 1
        throw new Error('must not connect')
      },
    })
    await expect(backend.probe()).resolves.toBe(false)
    expect(connects).toBe(0)
  })

  it('returns false when the connector rejects', async () => {
    let seen: UnixBusAddress | undefined
    const backend = createLinuxDbusBackend({
      address: BUS_ADDRESS,
      connect: (address) => {
        seen = address
        throw new Error('connection refused')
      },
    })
    await expect(backend.probe()).resolves.toBe(false)
    expect(seen).toEqual({ kind: 'path', name: '/run/user/1000/bus' })
  })

  it('bounds a connector that never settles', async () => {
    vi.useFakeTimers()
    const backend = createLinuxDbusBackend({
      address: BUS_ADDRESS,
      connect: () => new Promise<DbusTransport>(() => {}),
    })
    const probe = backend.probe()
    await vi.advanceTimersByTimeAsync(2000)
    await expect(probe).resolves.toBe(false)
  })

  it('times out a SASL handshake that never answers', async () => {
    vi.useFakeTimers()
    const h = createHarness()
    const probe = h.backend.probe()
    const fake = await fakeAt(h, 0)
    await fake.waitForWrite(0)
    await vi.advanceTimersByTimeAsync(2000)
    await expect(probe).resolves.toBe(false)
    expect(fake.closed).toBe(true)
  })

  it('probes false when SASL rejects the external credentials', async () => {
    const h = createHarness()
    const probe = h.backend.probe()
    const fake = await fakeAt(h, 0)
    await fake.waitForWrite(0)
    fake.emitData(Buffer.from('REJECTED EXTERNAL\r\n'))
    await expect(probe).resolves.toBe(false)
    expect(fake.closed).toBe(true)
  })

  it('probes false when the connector returns an already closed transport', async () => {
    const fake = new FakeTransport()
    fake.close()
    const backend = createLinuxDbusBackend({
      address: BUS_ADDRESS,
      connect: () => fake,
    })
    await expect(backend.probe()).resolves.toBe(false)
  })

  it('shares one capabilities call across cold probes and shows, then only sends Notify', async () => {
    vi.useFakeTimers()
    const h = createHarness()
    const probes = [h.backend.probe(), h.backend.probe()]
    const first = h.backend.show(ITEM)
    const fake = await fakeAt(h, 0)
    await pumpHandshake(fake)
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.frames.map((call) => call.member)).toEqual(['GetCapabilities'])
    expect(h.backend.clickStatus?.()).toBe('pending')
    await fake.capabilities()
    await expect(Promise.all(probes)).resolves.toEqual([true, true])
    expect(h.backend.clickStatus?.()).toBe('ready')
    await fake.notify(1)
    await expect(first).resolves.toEqual({ ok: true })
    const warm = Promise.all([h.backend.probe(), h.backend.show(ITEM)])
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.frames.map((call) => call.member)).toEqual(['Notify'])
    await fake.notify(2)
    await expect(warm).resolves.toEqual([true, { ok: true }])
    expect(h.addresses).toEqual([{ kind: 'path', name: '/run/user/1000/bus' }])
  })

  it.each([false, true])('displays text without actions (body-markup: %s)', async (markup) => {
    const caps = markup ? ['body-markup'] : []
    const h = createHarness()
    expect(h.backend.clickStatus?.()).toBe('pending')
    const probe = h.backend.probe()
    const fake = await fakeAt(h, 0)
    await expect(finishProbe(fake, probe, caps)).resolves.toBe(true)
    expect(h.backend.clickStatus?.()).toBe('unsupported')
    const text = '<a href="x">&amp;</a>'
    const show = h.backend.show({ ...ITEM, title: text, body: `${text}\u0000` })
    const notify = await fake.notify(42)
    expect(notify.body[3]).toBe(text)
    expect(notify.body[4]).toBe(markup ? '&lt;a href="x"&gt;&amp;amp;&lt;/a&gt;' : text)
    expect(notify.body[5]).toEqual([])
    await expect(show).resolves.toEqual({ ok: true })
    fake.action(42)
    expect(h.activations).toEqual([])
  })

  it('shows a standalone notification without advertising an absent callback', async () => {
    const fake = new FakeTransport()
    const backend = createLinuxDbusBackend({ address: BUS_ADDRESS, connect: () => fake })
    const show = backend.show(ITEM)
    await pumpHandshake(fake)
    await fake.capabilities()
    expect((await fake.notify(42)).body[5]).toEqual([])
    await expect(show).resolves.toEqual({ ok: true })
    expect(backend.clickStatus?.()).toBe('unsupported')
  })

  it('displays conservatively on a malformed capabilities reply and retries on demand', async () => {
    const h = createHarness()
    const first = h.backend.show({ ...ITEM, body: '<b>' })
    const fake = await fakeAt(h, 0)
    await pumpHandshake(fake)
    const query = await fake.nextFrame()
    expect(query.member).toBe('GetCapabilities')
    fake.reply(query, 's', ['actions'])
    expect((await fake.notify(42)).body.slice(4, 6)).toEqual(['&lt;b&gt;', []])
    await expect(first).resolves.toEqual({ ok: true })
    fake.action(42)
    expect(h.activations).toEqual([])
    expect(h.backend.clickStatus?.()).toBe('pending')
    const retry = h.backend.show(ITEM)
    await fake.capabilities()
    await fake.notify(43)
    await expect(retry).resolves.toEqual({ ok: true })
    expect(h.backend.clickStatus?.()).toBe('ready')
  })

  it('ignores a late capabilities reply after a handoff without sending to either owner', async () => {
    const h = createHarness()
    const probe = h.backend.probe()
    const show = h.backend.show(ITEM)
    const fake = await fakeAt(h, 0)
    await pumpHandshake(fake)
    const old = await fake.nextFrame()
    expect(old.member).toBe('GetCapabilities')
    fake.ownerChanged(NOTIFICATION_OWNER, NEXT_NOTIFICATION_OWNER)
    await expect(probe).resolves.toBe(false)
    await expect(show).resolves.toEqual({ ok: false, reason: 'stale-session' })
    const next = h.backend.show(ITEM)
    await fake.capabilities([], NEXT_NOTIFICATION_OWNER)
    await fake.notify(42, NEXT_NOTIFICATION_OWNER)
    await expect(next).resolves.toEqual({ ok: true })
    fake.reply(old, 'as', [['actions']])
    expect(h.backend.clickStatus?.()).toBe('unsupported')
    expect(fake.frames).toEqual([])
  })

  it('discards a timed-out query even if it answers during the next delivery', async () => {
    vi.useFakeTimers()
    const h = createHarness()
    const probe = h.backend.probe()
    const fake = await fakeAt(h, 0)
    await pumpHandshake(fake)
    const late = await fake.nextFrame()
    await vi.advanceTimersByTimeAsync(2000)
    await expect(probe).resolves.toBe(false)
    const show = h.backend.show(ITEM)
    fake.reply(late, 'as', [['actions']])
    await fake.capabilities([])
    expect((await fake.notify(42)).body[5]).toEqual([])
    await expect(show).resolves.toEqual({ ok: true })
    expect(h.backend.clickStatus?.()).toBe('unsupported')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('probes false when the notification service is unknown', async () => {
    const h = createHarness()
    const probe = h.backend.probe()
    const fake = await fakeAt(h, 0)
    await pumpMatches(fake)
    const owner = await fake.nextFrame()
    fake.replyError(owner, 'org.freedesktop.DBus.Error.NameHasNoOwner', 'no current owner')
    const start = await fake.nextFrame()
    expect(start).toMatchObject({ destination: BUS_NAME, member: 'StartServiceByName' })
    fake.replyError(start, 'org.freedesktop.DBus.Error.ServiceUnknown', 'no service')
    await expect(probe).resolves.toBe(false)
  })

  it.each(['signal', 'snapshot'])(
    'starts an activatable service and confirms its unique owner by %s',
    async (source) => {
      const h = createHarness()
      const show = h.backend.show(ITEM)
      const fake = await fakeAt(h, 0)
      await pumpMatches(fake)
      const owner = await fake.nextFrame()
      fake.replyError(owner, 'org.freedesktop.DBus.Error.NameHasNoOwner', 'no current owner')
      const start = await fake.nextFrame()
      expect(start).toMatchObject({
        destination: BUS_NAME,
        member: 'StartServiceByName',
        signature: 'su',
        body: [NOTIFICATIONS_INTERFACE, 0],
      })
      if (source === 'signal') fake.ownerChanged('', NOTIFICATION_OWNER)
      fake.reply(start, 'u', [source === 'signal' ? 1 : 2])
      if (source === 'snapshot') {
        const snapshot = await fake.nextFrame()
        expect(snapshot).toMatchObject({ destination: BUS_NAME, member: 'GetNameOwner' })
        fake.reply(snapshot, 's', [NOTIFICATION_OWNER])
      }
      await fake.capabilities()
      await fake.notify(1)
      await expect(show).resolves.toEqual({ ok: true })
    },
  )

  it('keeps an owner transition received with the initial snapshot reply', async () => {
    const h = createHarness()
    const probe = h.backend.probe()
    const fake = await fakeAt(h, 0)
    await pumpMatches(fake)
    const owner = await fake.nextFrame()
    fake.reply(owner, 's', [NOTIFICATION_OWNER])
    fake.ownerChanged(NOTIFICATION_OWNER, NEXT_NOTIFICATION_OWNER)
    const capabilities = await fake.nextFrame()
    expect(capabilities.destination).toBe(NEXT_NOTIFICATION_OWNER)
    fake.reply(capabilities, 'as', [[]])
    await expect(probe).resolves.toBe(true)
  })

  it('probes false when the handshake sends a malformed frame', async () => {
    const h = createHarness()
    const probe = h.backend.probe()
    const fake = await fakeAt(h, 0)
    const auth = await fake.waitForWrite(0)
    expect(auth[0]).toBe(0)
    fake.emitData(Buffer.from('OK 0123456789abcdef\r\n'))
    fake.emitData(Buffer.from([0x42, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0]))
    await expect(probe).resolves.toBe(false)
    expect(fake.closed).toBe(true)
  })

  it('sends Notify without the activation URL on the wire', async () => {
    const h = createHarness()
    const fake = await openReady(h)

    const show = h.backend.show(ITEM)
    const notify = await fake.nextFrame()
    expect(notify).toMatchObject({
      kind: 'method-call',
      destination: NOTIFICATION_OWNER,
      path: NOTIFICATIONS_PATH,
      interface: NOTIFICATIONS_INTERFACE,
      member: 'Notify',
      signature: 'susssasa{sv}i',
    })
    expect(notify.body).toEqual([
      'DSH',
      0,
      '',
      ITEM.title,
      ITEM.body,
      ['default', '打开'],
      HINTS,
      -1,
    ])

    const activationUrl = ITEM.activationUrl
    if (activationUrl === null) throw new Error('fixture has no activation URL')
    const written = Buffer.concat(fake.writes)
    expect(written.includes(Buffer.from(activationUrl))).toBe(false)

    fake.reply(notify, 'u', [42])
    await expect(show).resolves.toEqual({ ok: true })
  })

  it('omits the action and clears a reused id for an item with no click target', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const first = h.backend.show(ITEM)
    await fake.notify(43)
    await expect(first).resolves.toEqual({ ok: true })
    const show = h.backend.show({ ...ITEM, activationUrl: null })
    expect((await fake.notify(43)).body[5]).toEqual([])
    await expect(show).resolves.toEqual({ ok: true })
    fake.action(43)
    expect(h.activations).toEqual([])
  })

  it('invokes the activation callback once for the default action', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const show = h.backend.show(ITEM)
    const notify = await fake.nextFrame()
    fake.reply(notify, 'u', [42])
    await expect(show).resolves.toEqual({ ok: true })

    fake.action(99)
    fake.action(42, 'other')
    fake.action(42, '打开')
    expect(h.activations).toEqual([])

    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [42, 'default'])
    expect(h.activations).toEqual([ITEM.activationUrl])

    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [42, 'default'])
    expect(h.activations).toEqual([ITEM.activationUrl])
  })

  it('processes close and click signals in wire order even immediately after a Notify reply', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const closed = h.backend.show(ITEM)
    fake.reply(await fake.nextFrame(), 'u', [42])
    fake.signal(NOTIFICATIONS_INTERFACE, 'NotificationClosed', 'uu', [42, 1])
    await expect(closed).resolves.toEqual({ ok: true })
    fake.action(42)
    expect(h.activations).toEqual([])
    const clicked = h.backend.show(ITEM)
    fake.reply(await fake.nextFrame(), 'u', [42])
    fake.action(42)
    await expect(clicked).resolves.toEqual({ ok: true })
    expect(h.activations).toEqual([ITEM.activationUrl])
  })

  it('keeps an async activation mapped until its result says whether to retry', async () => {
    const fake = new FakeTransport()
    const calls: string[] = []
    let retryable = true
    const backend = createLinuxDbusBackend({
      address: BUS_ADDRESS,
      connect: () => fake,
      onActivate: async () => {
        calls.push('activated')
        return retryable
      },
    })
    await expect(finishProbe(fake, backend.probe())).resolves.toBe(true)

    const show = backend.show(ITEM)
    const notify = await fake.nextFrame()
    fake.reply(notify, 'u', [42])
    await expect(show).resolves.toEqual({ ok: true })

    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [42, 'default'])
    await new Promise((resolve) => setTimeout(resolve, 0))
    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [42, 'default'])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls).toHaveLength(2)

    retryable = false
    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [42, 'default'])
    await new Promise((resolve) => setTimeout(resolve, 0))
    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [42, 'default'])
    expect(calls).toHaveLength(3)
    await backend.dispose()
  })

  it('reports a throwing activation handler and keeps reading the bus', async () => {
    const fake = new FakeTransport()
    const errors: string[] = []
    const backend = createLinuxDbusBackend({
      address: BUS_ADDRESS,
      connect: () => fake,
      onActivate: () => {
        throw new Error('handler bug')
      },
      onError: (reason) => errors.push(reason),
    })
    await expect(finishProbe(fake, backend.probe())).resolves.toBe(true)

    const show = backend.show(ITEM)
    const notify = await fake.nextFrame()
    fake.reply(notify, 'u', [5])
    await expect(show).resolves.toEqual({ ok: true })

    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [5, 'default'])
    expect(errors).toEqual(['activation-handler-failed'])

    const next = backend.show(ITEM)
    const nextNotify = await fake.nextFrame()
    fake.reply(nextNotify, 'u', [6])
    await expect(next).resolves.toEqual({ ok: true })
  })

  it('ignores signals from other interfaces and malformed bodies', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const show = h.backend.show(ITEM)
    const notify = await fake.nextFrame()
    fake.reply(notify, 'u', [7])
    await expect(show).resolves.toEqual({ ok: true })

    fake.signal('org.example.Other', 'ActionInvoked', 'us', [7, 'default'])
    fake.signal(NOTIFICATIONS_INTERFACE, 'NotificationClosed', 'u', [7])
    fake.signal(NOTIFICATIONS_INTERFACE, 'NotificationClosed', 'uu', [7, 2], {
      sender: NEXT_NOTIFICATION_OWNER,
    })
    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 's', ['default'])
    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [7, 'default'], {
      path: '/org/example/Other',
    })
    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [7, 'default'], {
      sender: NEXT_NOTIFICATION_OWNER,
    })
    expect(h.activations).toEqual([])

    fake.signal(
      BUS_NAME,
      'NameOwnerChanged',
      'sss',
      [NOTIFICATIONS_INTERFACE, NOTIFICATION_OWNER, ''],
      { sender: NEXT_NOTIFICATION_OWNER, path: BUS_PATH },
    )
    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [7, 'default'])
    expect(h.activations).toEqual([ITEM.activationUrl])
  })

  it('correlates Notify replies only with the addressed service', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const show = h.backend.show(ITEM)
    const notify = await fake.nextFrame()
    fake.reply(notify, 'u', [41], NEXT_NOTIFICATION_OWNER)
    fake.reply(notify, 'u', [42])
    await expect(show).resolves.toEqual({ ok: true })
    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [41, 'default'])
    expect(h.activations).toEqual([])
    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [42, 'default'])
    expect(h.activations).toEqual([ITEM.activationUrl])
  })

  it('invalidates cached IDs and late delivery results across a service handoff', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const first = h.backend.show(ITEM)
    fake.reply(await fake.nextFrame(), 'u', [41])
    await expect(first).resolves.toEqual({ ok: true })

    const pending = h.backend.show(ITEM)
    fake.reply(await fake.nextFrame(), 'u', [42])
    fake.ownerChanged(NOTIFICATION_OWNER, NEXT_NOTIFICATION_OWNER)
    await expect(pending).resolves.toEqual({ ok: false, reason: 'stale-session' })
    for (const id of [41, 42]) {
      fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [id, 'default'], {
        sender: NEXT_NOTIFICATION_OWNER,
      })
    }
    expect(h.activations).toEqual([])

    expect(h.backend.clickStatus?.()).toBe('pending')
    const replacement = h.backend.show({ ...ITEM, body: '<test>' })
    await fake.capabilities(['actions', 'body-markup'], NEXT_NOTIFICATION_OWNER)
    const notify = await fake.notify(41, NEXT_NOTIFICATION_OWNER)
    expect(notify.body[4]).toBe('&lt;test&gt;')
    await expect(replacement).resolves.toEqual({ ok: true })
    expect(h.backend.clickStatus?.()).toBe('ready')
    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [41, 'default'], {
      sender: NEXT_NOTIFICATION_OWNER,
    })
    expect(h.activations).toEqual([ITEM.activationUrl])
  })

  it.each([NOTIFICATION_OWNER, NEXT_NOTIFICATION_OWNER])(
    'isolates pending clicks when %s reuses an id',
    async (owner) => {
      vi.useFakeTimers()
      const fake = new FakeTransport()
      const completion: Array<(retryable: boolean) => void> = []
      const backend = createLinuxDbusBackend({
        address: BUS_ADDRESS,
        connect: () => fake,
        onActivate: () => new Promise<boolean>((resolve) => completion.push(resolve)),
      })
      const probe = backend.probe()
      await expect(finishProbe(fake, probe)).resolves.toBe(true)

      const first = backend.show(ITEM)
      fake.reply(await fake.nextFrame(), 'u', [42])
      await expect(first).resolves.toEqual({ ok: true })
      fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [42, 'default'])
      expect(completion).toHaveLength(1)

      if (owner !== NOTIFICATION_OWNER) fake.ownerChanged(NOTIFICATION_OWNER, owner)
      const second = backend.show(ITEM)
      if (owner !== NOTIFICATION_OWNER) await fake.capabilities(['actions'], owner)
      await fake.notify(42, owner)
      await expect(second).resolves.toEqual({ ok: true })
      const clickAgain = (): void => fake.action(42, 'default', owner)
      clickAgain()
      expect(completion).toHaveLength(2)
      completion[0]?.(false)
      await vi.advanceTimersByTimeAsync(0)
      clickAgain()
      expect(completion).toHaveLength(2)
      completion[1]?.(true)
      await vi.advanceTimersByTimeAsync(0)
      clickAgain()
      expect(completion).toHaveLength(3)
      completion[2]?.(false)
      await backend.dispose()
    },
  )

  it('times out a Notify call and reports a safe failure reason', async () => {
    vi.useFakeTimers()
    const h = createHarness()
    const fake = await openReady(h)
    const show = h.backend.show(ITEM)
    const notify = await fake.nextFrame()
    expect(notify.member).toBe('Notify')
    await vi.advanceTimersByTimeAsync(2000)
    await expect(show).resolves.toEqual({ ok: false, reason: 'call-timeout' })

    fake.reply(notify, 'u', [42])
    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [42, 'default'])
    expect(h.activations).toEqual([])
  })

  it('reports notify-rejected when the service returns an error message', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const show = h.backend.show(ITEM)
    const notify = await fake.nextFrame()
    fake.replyError(notify, 'org.freedesktop.Notifications.Error', 'denied')
    await expect(show).resolves.toEqual({ ok: false, reason: 'notify-rejected' })
  })

  it('reports notify-invalid-reply when the id is not a uint32', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const show = h.backend.show(ITEM)
    const notify = await fake.nextFrame()
    fake.reply(notify, 's', ['not-an-id'])
    await expect(show).resolves.toEqual({ ok: false, reason: 'notify-invalid-reply' })
  })

  it('strips NUL from notification text at the D-Bus boundary', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const show = h.backend.show({
      ...ITEM,
      title: 'a\u0000b',
      body: 'c\u0000d',
    })
    const notify = await fake.nextFrame()
    expect(notify.body[3]).toBe('ab')
    expect(notify.body[4]).toBe('cd')
    fake.reply(notify, 'u', [1])
    await expect(show).resolves.toEqual({ ok: true })
  })

  it('limits text by code points after stripping NUL', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const prefix = 'a'.repeat(4_095)
    const body = '😀'.repeat(4_095)
    const show = h.backend.show({ ...ITEM, title: `${prefix}\u0000😀tail`, body })
    const notify = await fake.nextFrame()
    expect(notify.body[3]).toBe(`${prefix}😀`)
    expect(notify.body[4]).toBe(body)
    fake.reply(notify, 'u', [1])
    await expect(show).resolves.toEqual({ ok: true })
  })

  it('lets a second show wait for the in-flight connection instead of failing', async () => {
    const h = createHarness()
    const first = h.backend.show(ITEM)
    const second = h.backend.show({ ...ITEM, deliveryId: 'd_0000000000000002' })
    const fake = await fakeAt(h, 0)
    await pumpHandshake(fake)
    await fake.capabilities()
    await fake.notify(1)
    await fake.notify(2)
    await expect(first).resolves.toEqual({ ok: true })
    await expect(second).resolves.toEqual({ ok: true })
    expect(h.addresses).toHaveLength(1)
  })

  it('routes concurrent notifications by reply serial and notification id', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const secondItem: NotificationItem = {
      ...ITEM,
      deliveryId: 'd_fedcba9876543210',
      activationUrl: 'ddn1.second-token',
    }
    const firstShow = h.backend.show(ITEM)
    const secondShow = h.backend.show(secondItem)
    const firstNotify = await fake.nextFrame()
    const secondNotify = await fake.nextFrame()
    expect(firstNotify.serial).not.toBe(secondNotify.serial)

    fake.reply(secondNotify, 'u', [8])
    fake.reply(firstNotify, 'u', [7])
    await expect(firstShow).resolves.toEqual({ ok: true })
    await expect(secondShow).resolves.toEqual({ ok: true })

    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [8, 'default'])
    expect(h.activations).toEqual([secondItem.activationUrl])
  })

  it('forgets notification ids beyond the tracked bound', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const shows: Array<Promise<unknown>> = []
    for (let index = 0; index < 17; index += 1) {
      shows.push(
        h.backend.show({
          ...ITEM,
          deliveryId: `d_${String(index).padStart(16, '0')}`,
        }),
      )
    }
    for (let index = 0; index < 17; index += 1) {
      const notify = await fake.nextFrame()
      expect(notify.member).toBe('Notify')
      fake.reply(notify, 'u', [100 + index])
    }
    await Promise.all(shows)

    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [100, 'default'])
    expect(h.activations).toEqual([])
    fake.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [116, 'default'])
    expect(h.activations).toEqual([ITEM.activationUrl])
  })

  it('cancels a pending connection on dispose and closes a late transport', async () => {
    vi.useFakeTimers()
    const fake = new FakeTransport()
    let connected!: (transport: DbusTransport) => void
    const connection = new Promise<DbusTransport>((resolve) => {
      connected = resolve
    })
    const connect = vi.fn<DbusConnector>(() => connection)
    const backend = createLinuxDbusBackend({ address: BUS_ADDRESS, connect })
    const show = backend.show(ITEM)
    await Promise.resolve()
    expect(connect).toHaveBeenCalledOnce()
    await backend.dispose()
    expect(connect.mock.calls[0]?.[1].aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    await expect(show).resolves.toEqual({ ok: false, reason: 'disposed' })
    connected(fake)
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.closed).toBe(true)
    expect(fake.writes).toHaveLength(0)
  })

  it('skips opening a transport when disposed before setup starts', async () => {
    const connect = vi.fn(() => new FakeTransport())
    const backend = createLinuxDbusBackend({ address: BUS_ADDRESS, connect })
    const probe = backend.probe()
    await backend.dispose()
    await expect(probe).resolves.toBe(false)
    expect(connect).not.toHaveBeenCalled()
  })

  it('clears its timers on dispose', async () => {
    vi.useFakeTimers()
    const h = createHarness()
    const fake = await openReady(h)
    const show = h.backend.show(ITEM)
    const notify = await fake.nextFrame()
    expect(notify.member).toBe('Notify')
    await h.backend.dispose()
    await expect(show).resolves.toEqual({ ok: false, reason: 'disposed' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('dispose is idempotent, rejects pending calls, and closes the transport', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const show = h.backend.show(ITEM)
    const notify = await fake.nextFrame()
    expect(notify.member).toBe('Notify')

    await h.backend.dispose()
    await h.backend.dispose()
    await expect(show).resolves.toEqual({ ok: false, reason: 'disposed' })
    expect(fake.closed).toBe(true)
    await expect(h.backend.probe()).resolves.toBe(false)
    expect(h.addresses).toHaveLength(1)
  })

  it('reconnects on the next show after a bus drop', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    fake.emitClose()
    expect(h.backend.clickStatus?.()).toBe('pending')

    const show = h.backend.show(ITEM)
    const retry = await fakeAt(h, 1)
    await pumpHandshake(retry)
    await retry.capabilities([])
    expect((await retry.notify(42)).body[5]).toEqual([])
    await expect(show).resolves.toEqual({ ok: true })
    expect(h.backend.clickStatus?.()).toBe('unsupported')
    retry.action(42)
    expect(h.activations).toEqual([])
    expect(h.addresses).toHaveLength(2)
  })

  it('forgets activation ids recorded before a bus drop', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const first = h.backend.show(ITEM)
    const firstNotify = await fake.nextFrame()
    fake.reply(firstNotify, 'u', [42])
    await expect(first).resolves.toEqual({ ok: true })
    fake.emitClose()

    const second = h.backend.show({
      ...ITEM,
      deliveryId: 'd_0000000000000002',
      activationUrl: 'ddn1.second-token',
    })
    const retry = await fakeAt(h, 1)
    await pumpHandshake(retry)
    await retry.capabilities()
    await retry.notify(43)
    await expect(second).resolves.toEqual({ ok: true })

    // The old id is not reused by this session; a stale signal for it must
    // not fire an activation recorded before the connection was lost.
    retry.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [42, 'default'])
    expect(h.activations).toEqual([])
    retry.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [43, 'default'])
    expect(h.activations).toEqual(['ddn1.second-token'])
  })

  it('closes the session on a malformed frame and reconnects on the next show', async () => {
    const h = createHarness()
    const fake = await openReady(h)
    const hostile = Buffer.alloc(16)
    hostile[0] = 0x6c
    hostile[1] = 2
    hostile[3] = 1
    hostile.writeUInt32LE(1, 8)
    hostile.writeUInt32LE(0x7fffffff, 12)
    fake.emitData(hostile)

    const show = h.backend.show(ITEM)
    const retry = await fakeAt(h, 1)
    await pumpHandshake(retry)
    await retry.capabilities()
    await retry.notify(42)
    await expect(show).resolves.toEqual({ ok: true })
    expect(fake.closed).toBe(true)
    expect(h.addresses).toHaveLength(2)
  })
})
