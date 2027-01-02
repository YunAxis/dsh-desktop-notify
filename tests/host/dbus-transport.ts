// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { expect } from 'vitest'
import {
  type DbusMessage,
  encodeMessage,
  readFrame,
  type UnixBusAddress,
  type WireValue,
} from '../../src/host/native/dbus-wire.ts'
import {
  createLinuxDbusBackend,
  type DbusConnector,
  type DbusTransport,
} from '../../src/host/native/linux-notify.ts'

export const BUS_ADDRESS = 'unix:path=/run/user/1000/bus'
export const BUS_NAME = 'org.freedesktop.DBus'
export const BUS_PATH = '/org/freedesktop/DBus'
export const NOTIFICATIONS_INTERFACE = 'org.freedesktop.Notifications'
export const NOTIFICATIONS_PATH = '/org/freedesktop/Notifications'
export const NOTIFICATION_OWNER = ':1.51'
export const NEXT_NOTIFICATION_OWNER = ':1.52'

export class FakeTransport implements DbusTransport {
  readonly writes: Buffer[] = []
  readonly frames: DbusMessage[] = []
  closed = false
  invalidReason: string | null = null

  #dataListeners: Array<(chunk: Buffer) => void> = []
  #closeListeners: Array<(reason: string) => void> = []
  #writeWaiters: Array<() => void> = []
  #frameWaiters: Array<() => void> = []
  #frameBuffer = Buffer.alloc(0)
  #beginSeen = false
  #replySerial = 1000

  write(chunk: Buffer): void {
    if (this.closed) throw new Error('transport closed')
    this.writes.push(Buffer.from(chunk))
    if (!this.#beginSeen) {
      if (chunk.toString('latin1').includes('BEGIN\r\n')) this.#beginSeen = true
      this.#notifyWrites()
      return
    }
    this.#frameBuffer = Buffer.concat([this.#frameBuffer, chunk])
    this.#drainFrames()
    this.#notifyWrites()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const listener of this.#closeListeners) listener('closed')
    this.#closeListeners = []
  }

  onData(listener: (chunk: Buffer) => void): void {
    if (this.closed) return
    this.#dataListeners.push(listener)
  }

  onClose(listener: (reason: string) => void): void {
    if (this.closed) {
      listener('closed')
      return
    }
    this.#closeListeners.push(listener)
  }

  emitData(chunk: Buffer): void {
    for (const listener of this.#dataListeners) listener(chunk)
  }

  emitClose(): void {
    this.close()
  }

  reply(
    call: DbusMessage,
    signature: string,
    body: readonly WireValue[],
    sender = call.destination ?? NOTIFICATION_OWNER,
  ): void {
    this.emitData(
      encodeMessage({
        kind: 'method-return',
        serial: this.#nextReplySerial(),
        replySerial: call.serial,
        sender,
        signature,
        body,
      }),
    )
  }

  replyError(
    call: DbusMessage,
    errorName: string,
    text: string,
    sender = call.destination ?? NOTIFICATION_OWNER,
  ): void {
    this.emitData(
      encodeMessage({
        kind: 'error',
        serial: this.#nextReplySerial(),
        replySerial: call.serial,
        sender,
        errorName,
        signature: 's',
        body: [text],
      }),
    )
  }

  signal(
    interfaceName: string,
    member: string,
    signature: string,
    body: readonly WireValue[],
    headers: { readonly sender?: string; readonly path?: string } = {},
  ): void {
    this.emitData(
      encodeMessage({
        kind: 'signal',
        serial: this.#nextReplySerial(),
        path: headers.path ?? NOTIFICATIONS_PATH,
        sender: headers.sender ?? NOTIFICATION_OWNER,
        interface: interfaceName,
        member,
        signature,
        body,
      }),
    )
  }

  ownerChanged(previous: string, next: string): void {
    this.signal(BUS_NAME, 'NameOwnerChanged', 'sss', [NOTIFICATIONS_INTERFACE, previous, next], {
      sender: BUS_NAME,
      path: BUS_PATH,
    })
  }

  async capabilities(
    values: readonly string[] = ['actions'],
    owner = NOTIFICATION_OWNER,
  ): Promise<void> {
    const call = await this.nextFrame()
    expect(call).toMatchObject({ member: 'GetCapabilities', destination: owner })
    this.reply(call, 'as', [values])
  }

  async notify(id: number, owner = NOTIFICATION_OWNER): Promise<DbusMessage> {
    const call = await this.nextFrame()
    expect(call).toMatchObject({ member: 'Notify', destination: owner })
    this.reply(call, 'u', [id])
    return call
  }

  action(id: number, key = 'default', sender = NOTIFICATION_OWNER): void {
    this.signal(NOTIFICATIONS_INTERFACE, 'ActionInvoked', 'us', [id, key], { sender })
  }

  async waitForWrite(index: number): Promise<Buffer> {
    while (this.writes.length <= index) {
      await new Promise<void>((resolve) => this.#writeWaiters.push(resolve))
    }
    const write = this.writes[index]
    if (write === undefined) throw new Error('missing write')
    return write
  }

  async nextFrame(): Promise<DbusMessage> {
    while (this.frames.length === 0) {
      await new Promise<void>((resolve) => this.#frameWaiters.push(resolve))
    }
    const frame = this.frames.shift()
    if (frame === undefined) throw new Error('missing frame')
    return frame
  }

  #nextReplySerial(): number {
    this.#replySerial += 1
    return this.#replySerial
  }

  #drainFrames(): void {
    for (;;) {
      const result = readFrame(this.#frameBuffer)
      if (result.kind === 'incomplete') return
      if (result.kind === 'invalid') {
        this.invalidReason = result.reason
        return
      }
      this.#frameBuffer = this.#frameBuffer.subarray(result.bytes)
      this.frames.push(result.message)
      this.#notifyFrames()
    }
  }

  #notifyWrites(): void {
    const waiters = this.#writeWaiters
    this.#writeWaiters = []
    for (const waiter of waiters) waiter()
  }

  #notifyFrames(): void {
    const waiters = this.#frameWaiters
    this.#frameWaiters = []
    for (const waiter of waiters) waiter()
  }
}

interface Harness {
  readonly backend: ReturnType<typeof createLinuxDbusBackend>
  readonly fakes: FakeTransport[]
  readonly activations: string[]
  readonly addresses: UnixBusAddress[]
  readonly waiters: Array<() => void>
}

export function createHarness(): Harness {
  const fakes: FakeTransport[] = []
  const activations: string[] = []
  const addresses: UnixBusAddress[] = []
  const waiters: Array<() => void> = []
  const connector: DbusConnector = (address) => {
    addresses.push(address)
    const fake = new FakeTransport()
    fakes.push(fake)
    for (const waiter of waiters.splice(0)) waiter()
    return fake
  }
  const backend = createLinuxDbusBackend({
    address: BUS_ADDRESS,
    connect: connector,
    onActivate: (url) => {
      activations.push(url)
    },
  })
  return { backend, fakes, activations, addresses, waiters }
}

export async function fakeAt(h: Harness, index: number): Promise<FakeTransport> {
  while (h.fakes.length <= index) {
    await new Promise<void>((resolve) => h.waiters.push(resolve))
  }
  const fake = h.fakes[index]
  if (fake === undefined) throw new Error('missing transport')
  return fake
}

/** Answer SASL, Hello, and the match rules before the initial owner snapshot. */
export async function pumpMatches(fake: FakeTransport): Promise<void> {
  const auth = await fake.waitForWrite(0)
  expect(auth[0]).toBe(0)
  expect(auth.subarray(1).toString('ascii')).toMatch(/^AUTH EXTERNAL [0-9a-f]+\r\n$/)
  fake.emitData(Buffer.from('OK 0123456789abcdef\r\n'))

  const hello = await fake.nextFrame()
  expect(hello).toMatchObject({
    kind: 'method-call',
    destination: 'org.freedesktop.DBus',
    path: '/org/freedesktop/DBus',
    interface: 'org.freedesktop.DBus',
    member: 'Hello',
    signature: '',
    body: [],
  })
  fake.reply(hello, 's', [':1.42'])

  const ownerMatch = await fake.nextFrame()
  expect(ownerMatch).toMatchObject({
    kind: 'method-call',
    destination: BUS_NAME,
    member: 'AddMatch',
  })
  expect(ownerMatch.body[0]).toContain("member='NameOwnerChanged'")
  expect(ownerMatch.body[0]).toContain(`arg0='${NOTIFICATIONS_INTERFACE}'`)
  fake.reply(ownerMatch, '', [])

  const actionMatch = await fake.nextFrame()
  expect(actionMatch).toMatchObject({
    kind: 'method-call',
    destination: BUS_NAME,
    member: 'AddMatch',
  })
  expect(actionMatch.body[0]).toContain(`sender='${NOTIFICATIONS_INTERFACE}'`)
  expect(actionMatch.body[0]).toContain(`interface='${NOTIFICATIONS_INTERFACE}'`)
  expect(actionMatch.body[0]).toContain(`path='${NOTIFICATIONS_PATH}'`)
  expect(actionMatch.body[0]).not.toContain('member=')
  fake.reply(actionMatch, '', [])
}

export async function pumpHandshake(fake: FakeTransport): Promise<void> {
  await pumpMatches(fake)
  const owner = await fake.nextFrame()
  expect(owner).toMatchObject({ destination: BUS_NAME, member: 'GetNameOwner', signature: 's' })
  expect(owner.body).toEqual([NOTIFICATIONS_INTERFACE])
  fake.reply(owner, 's', [NOTIFICATION_OWNER])
}

/** Complete a probe that is already in flight and return its result. */
export async function finishProbe(
  fake: FakeTransport,
  probe: Promise<boolean>,
  capabilities: readonly string[] = ['actions'],
): Promise<boolean> {
  await pumpHandshake(fake)
  await fake.capabilities(capabilities)
  return probe
}

export async function openReady(h: Harness): Promise<FakeTransport> {
  const probe = h.backend.probe()
  const fake = await fakeAt(h, 0)
  await expect(finishProbe(fake, probe)).resolves.toBe(true)
  return fake
}
