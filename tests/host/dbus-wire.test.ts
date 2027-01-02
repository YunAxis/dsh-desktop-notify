// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import * as fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type DbusMessage,
  type DbusMessageKind,
  encodeMessage,
  type OutgoingMessage,
  parseSessionBusAddress,
  readFrame,
} from '../../src/host/native/dbus-wire.ts'
import { resolveSessionBusAddress } from '../../src/host/native/linux-notify.ts'

const NOTIFICATIONS_INTERFACE = 'org.freedesktop.Notifications'
const NOTIFICATIONS_PATH = '/org/freedesktop/Notifications'

function decodeFrame(buffer: Buffer): { message: DbusMessage; bytes: number } {
  const result = readFrame(buffer)
  if (result.kind !== 'message') {
    throw new Error(`expected one message, got ${result.kind}`)
  }
  return { message: result.message, bytes: result.bytes }
}

function encodeAndDecode(message: OutgoingMessage): DbusMessage {
  return decodeFrame(encodeMessage(message)).message
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('D-Bus session bus address', () => {
  it('parses unix:path, unix:abstract, and escaped values', () => {
    expect(parseSessionBusAddress('unix:path=/run/user/1000/bus')).toEqual({
      kind: 'path',
      name: '/run/user/1000/bus',
    })
    expect(parseSessionBusAddress('unix:abstract=/tmp/dbus-abc,guid=ff00')).toEqual({
      kind: 'abstract',
      name: '/tmp/dbus-abc',
    })
    expect(parseSessionBusAddress('unix:path=%2Frun%2Fuser%2F1000%2Fbus')).toEqual({
      kind: 'path',
      name: '/run/user/1000/bus',
    })
  })

  it('falls back to XDG_RUNTIME_DIR and then /run/user/<uid>', () => {
    expect(resolveSessionBusAddress({}, null)).toBeUndefined()
    expect(
      parseSessionBusAddress(resolveSessionBusAddress({ XDG_RUNTIME_DIR: '/run/user/7' }, 7)),
    ).toEqual({ kind: 'path', name: '/run/user/7/bus' })
    expect(parseSessionBusAddress(resolveSessionBusAddress({}, 1000))).toEqual({
      kind: 'path',
      name: '/run/user/1000/bus',
    })
    expect(
      resolveSessionBusAddress({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/explicit' }, 1000),
    ).toBe('unix:path=/tmp/explicit')
  })

  it('uses the first supported entry and skips other transports', () => {
    expect(parseSessionBusAddress('tcp:host=127.0.0.1,port=1234;unix:path=/tmp/bus')).toEqual({
      kind: 'path',
      name: '/tmp/bus',
    })
    expect(parseSessionBusAddress('unix:path=/tmp/a;unix:path=/tmp/b')).toEqual({
      kind: 'path',
      name: '/tmp/a',
    })
  })

  it('returns null for missing, empty, malformed, or unsupported addresses', () => {
    for (const raw of [
      undefined,
      '',
      'tcp:host=127.0.0.1,port=1234',
      'unix:abstract=',
      'unix:path=%',
      'unix:abstract=%00',
      'autolaunch:',
    ]) {
      expect(parseSessionBusAddress(raw), String(raw)).toBeNull()
    }
  })
})

describe('D-Bus wire codec', () => {
  // Hand-assembled from the D-Bus specification: a method return carrying the
  // string "ok", reply_serial 5, and the header field array at offset 16.
  const GOLDEN_RETURN = Buffer.from(
    '6c02000107000000010000000f000000' + '05017500050000000801670001730000' + '020000006f6b00',
    'hex',
  )

  // Same header, body signature "as" and one element "body".
  const GOLDEN_STRING_ARRAY_RETURN = Buffer.from(
    '6c0200010d0000000100000010000000' +
      '05017500050000000801670002617300' +
      '0900000004000000626f647900',
    'hex',
  )

  it('decodes a hand-assembled method return', () => {
    const { message, bytes } = decodeFrame(GOLDEN_RETURN)
    expect(bytes).toBe(GOLDEN_RETURN.length)
    expect(message).toMatchObject({
      kind: 'method-return',
      serial: 1,
      replySerial: 5,
      signature: 's',
      body: ['ok'],
    })
  })

  // A method call to /x with an extension header field (code 200) whose value
  // is the string "abc". Unknown fields must be skipped, not rejected.
  const GOLDEN_UNKNOWN_HEADER = Buffer.from(
    '6c01000100000000010000001c000000' +
      '01016f00020000002f7800' +
      '0000000000' +
      'c80173000300000061626300' +
      '00000000',
    'hex',
  )

  it('ignores an unknown header field with a valid value', () => {
    const { message } = decodeFrame(GOLDEN_UNKNOWN_HEADER)
    expect(message).toMatchObject({ kind: 'method-call', serial: 1, path: '/x' })
  })

  it('decodes a hand-assembled uint32-length string array', () => {
    const { message } = decodeFrame(GOLDEN_STRING_ARRAY_RETURN)
    expect(message.signature).toBe('as')
    expect(message.body).toEqual([['body']])
  })

  it('round-trips every message kind the backend exchanges', () => {
    const messages: OutgoingMessage[] = [
      {
        kind: 'method-call',
        serial: 1,
        destination: 'org.freedesktop.DBus',
        path: '/org/freedesktop/DBus',
        interface: 'org.freedesktop.DBus',
        member: 'Hello',
        signature: '',
        body: [],
      },
      {
        kind: 'method-call',
        serial: 2,
        destination: 'org.freedesktop.DBus',
        path: '/org/freedesktop/DBus',
        interface: 'org.freedesktop.DBus',
        member: 'AddMatch',
        signature: 's',
        body: ["type='signal'"],
      },
      {
        kind: 'method-return',
        serial: 3,
        replySerial: 2,
        signature: 'u',
        body: [42],
      },
      {
        kind: 'error',
        serial: 4,
        replySerial: 2,
        errorName: 'org.freedesktop.DBus.Error.ServiceUnknown',
        signature: 's',
        body: ['no such service'],
      },
      {
        kind: 'signal',
        serial: 5,
        path: NOTIFICATIONS_PATH,
        interface: NOTIFICATIONS_INTERFACE,
        member: 'ActionInvoked',
        signature: 'us',
        body: [42, 'default'],
      },
    ]

    const kinds: DbusMessageKind[] = messages.map((message) => message.kind)
    messages.forEach((message, index) => {
      const decoded = encodeAndDecode(message)
      expect(decoded, kinds[index]).toMatchObject({
        kind: message.kind,
        serial: message.serial,
        signature: message.signature ?? '',
        body: message.body ?? [],
      })
    })
  })

  it('round-trips a Notify body with an empty hint dictionary as a map', () => {
    const frame = encodeMessage({
      kind: 'method-call',
      serial: 6,
      destination: NOTIFICATIONS_INTERFACE,
      path: NOTIFICATIONS_PATH,
      interface: NOTIFICATIONS_INTERFACE,
      member: 'Notify',
      signature: 'susssasa{sv}i',
      body: ['DSH', 0, '', 'title', 'body', ['default', '打开'], [], -1],
    })
    const { message } = decodeFrame(frame)
    expect(message.signature).toBe('susssasa{sv}i')
    expect(message.body).toEqual([
      'DSH',
      0,
      '',
      'title',
      'body',
      ['default', '打开'],
      new Map(),
      -1,
    ])
  })

  it('splits one stream at every byte boundary into incomplete then one message', () => {
    const frame = encodeMessage({
      kind: 'method-call',
      serial: 2,
      destination: 'org.freedesktop.DBus',
      path: '/org/freedesktop/DBus',
      interface: 'org.freedesktop.DBus',
      member: 'AddMatch',
      signature: 's',
      body: ["type='signal'"],
    })
    for (let cut = 0; cut < frame.length; cut += 1) {
      expect(readFrame(frame.subarray(0, cut)), `cut=${cut}`).toEqual({ kind: 'incomplete' })
    }
    expect(decodeFrame(frame).message.serial).toBe(2)
  })

  it('consumes exactly one message from a concatenated stream', () => {
    const first = encodeMessage({
      kind: 'method-return',
      serial: 1,
      replySerial: 1,
      signature: 's',
      body: ['first'],
    })
    const second = encodeMessage({
      kind: 'signal',
      serial: 2,
      path: NOTIFICATIONS_PATH,
      interface: NOTIFICATIONS_INTERFACE,
      member: 'ActionInvoked',
      signature: 'us',
      body: [7, 'default'],
    })
    const stream = Buffer.concat([first, second])
    const one = readFrame(stream)
    expect(one.kind).toBe('message')
    if (one.kind !== 'message') throw new Error('unreachable')
    expect(one.bytes).toBe(first.length)
    expect(one.message.body).toEqual(['first'])
    const two = readFrame(stream.subarray(one.bytes))
    expect(two.kind).toBe('message')
    if (two.kind !== 'message') throw new Error('unreachable')
    expect(two.message.kind).toBe('signal')
    expect(two.message.body).toEqual([7, 'default'])
  })

  it('rejects big-endian and unknown-protocol frames', () => {
    const frame = encodeMessage({ kind: 'method-return', serial: 1, replySerial: 1 })
    const bigEndian = Buffer.from(frame)
    bigEndian[0] = 0x42
    expect(readFrame(bigEndian)).toEqual({ kind: 'invalid', reason: 'endianness' })
    const nextVersion = Buffer.from(frame)
    nextVersion[3] = 2
    expect(readFrame(nextVersion)).toEqual({ kind: 'invalid', reason: 'protocol-version' })
  })

  it('rejects declared header and body lengths above the caps before buffering', () => {
    const frame = Buffer.alloc(16)
    frame[0] = 0x6c
    frame[1] = 2
    frame[3] = 1
    frame.writeUInt32LE(1, 8)
    frame.writeUInt32LE(0xffffffff, 12)
    expect(readFrame(frame)).toEqual({ kind: 'invalid', reason: 'header-too-large' })

    frame.writeUInt32LE(0, 12)
    frame.writeUInt32LE(0x7fffffff, 4)
    expect(readFrame(frame)).toEqual({ kind: 'invalid', reason: 'body-too-large' })
  })

  it('rejects a string that runs past the message end', () => {
    const frame = encodeMessage({
      kind: 'method-return',
      serial: 1,
      replySerial: 1,
      signature: 's',
      body: ['x'],
    })
    const headerLength = frame.readUInt32LE(12)
    const bodyStart = 16 + headerLength + ((8 - ((16 + headerLength) % 8)) % 8)
    frame.writeUInt32LE(100, bodyStart)
    expect(readFrame(frame)).toEqual({ kind: 'invalid', reason: 'read past message end' })
  })

  it('rejects an array length above the cap', () => {
    const frame = encodeMessage({
      kind: 'method-return',
      serial: 1,
      replySerial: 1,
      signature: 'as',
      body: [['body']],
    })
    const headerLength = frame.readUInt32LE(12)
    const bodyStart = 16 + headerLength + ((8 - ((16 + headerLength) % 8)) % 8)
    frame.writeUInt32LE(0xfffff, bodyStart)
    expect(readFrame(frame)).toEqual({ kind: 'invalid', reason: 'array-too-large' })
  })

  it('rejects invalid UTF-8 and embedded NUL in a decoded string', () => {
    const invalidUtf8 = encodeMessage({
      kind: 'method-return',
      serial: 1,
      replySerial: 1,
      signature: 's',
      body: ['x'],
    })
    const headerLength = invalidUtf8.readUInt32LE(12)
    const bodyStart = 16 + headerLength + ((8 - ((16 + headerLength) % 8)) % 8)
    invalidUtf8[bodyStart + 4] = 0xff
    expect(readFrame(invalidUtf8)).toEqual({ kind: 'invalid', reason: 'string-utf8' })

    const embeddedNul = encodeMessage({
      kind: 'method-return',
      serial: 1,
      replySerial: 1,
      signature: 's',
      body: ['x'],
    })
    embeddedNul[bodyStart + 4] = 0
    expect(readFrame(embeddedNul)).toEqual({ kind: 'invalid', reason: 'string-nul' })
  })

  it('never throws on arbitrary bytes', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 700 }), (bytes) => {
        const result = readFrame(Buffer.from(bytes))
        expect(['incomplete', 'invalid', 'message']).toContain(result.kind)
      }),
    )
  })

  it('encodes a non-empty hint dictionary as string variants', () => {
    const encoded = encodeMessage({
      kind: 'method-call',
      serial: 1,
      destination: NOTIFICATIONS_INTERFACE,
      path: NOTIFICATIONS_PATH,
      interface: NOTIFICATIONS_INTERFACE,
      member: 'Notify',
      signature: 'susssasa{sv}i',
      body: ['DSH', 0, '', 't', 'b', ['default', '打开'], new Map([['x', 'y']]), -1],
    })
    const decoded = decodeFrame(encoded)
    expect(decoded.message.body[6]).toEqual(new Map([['x', 'y']]))
  })

  it('rejects a variant value the codec cannot type', () => {
    expect(() =>
      encodeMessage({
        kind: 'method-call',
        serial: 1,
        destination: NOTIFICATIONS_INTERFACE,
        path: NOTIFICATIONS_PATH,
        interface: NOTIFICATIONS_INTERFACE,
        member: 'Notify',
        signature: 'susssasa{sv}i',
        body: ['DSH', 0, '', 't', 'b', ['default', '打开'], new Map([['x', [1]]]), -1],
      }),
    ).toThrow(RangeError)
  })
})
