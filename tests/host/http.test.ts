// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  isDirectHostRequest,
  isLoopbackRequest,
  isSameOrigin,
  readBoundedBody,
} from '../../src/host/routes/http.ts'
import { fakeRequest } from './fake-http.ts'

describe('route origin admission', () => {
  it('accepts the webserver origin when a reverse proxy rewrites Host', () => {
    const req = fakeRequest({
      url: '/',
      headers: { origin: 'https://public.example', host: '127.0.0.1:3080' },
    })
    expect(isSameOrigin(req, () => 'https://public.example')).toBe(true)
    expect(isSameOrigin(req)).toBe(false)
  })

  it('only resolves the advertised origin when the direct comparison does not settle it', () => {
    let reads = 0
    const advertised = () => {
      reads += 1
      throw new Error('listener not bound')
    }
    expect(isSameOrigin(fakeRequest({ url: '/' }), advertised)).toBe(true)
    const host = 'localhost:1'
    expect(
      isSameOrigin(
        fakeRequest({ url: '/', headers: { host, origin: `http://${host}` } }),
        advertised,
      ),
    ).toBe(true)
    expect(
      isSameOrigin(
        fakeRequest({ url: '/', headers: { 'sec-fetch-site': 'cross-site' } }),
        advertised,
      ),
    ).toBe(false)
    expect(reads).toBe(0)
    expect(
      isSameOrigin(
        fakeRequest({ url: '/', headers: { origin: 'https://proxy.example.test' } }),
        advertised,
      ),
    ).toBe(false)
    expect(reads).toBe(1)
  })

  it('still rejects a cross-site fetch and an unknown origin', () => {
    const crossSite = fakeRequest({
      url: '/',
      headers: {
        origin: 'https://public.example',
        host: '127.0.0.1:3080',
        'sec-fetch-site': 'cross-site',
      },
    })
    expect(isSameOrigin(crossSite, () => 'https://public.example')).toBe(false)
    const unknown = fakeRequest({
      url: '/',
      headers: { origin: 'https://evil.example', host: '127.0.0.1:3080' },
    })
    expect(isSameOrigin(unknown, () => 'https://public.example')).toBe(false)
  })
})

describe('loopback detection', () => {
  it('accepts IPv4 and IPv6 loopback', () => {
    expect(isLoopbackRequest(fakeRequest({ url: '/', remoteAddress: '127.0.0.1' }))).toBe(true)
    expect(isLoopbackRequest(fakeRequest({ url: '/', remoteAddress: '::1' }))).toBe(true)
    expect(isLoopbackRequest(fakeRequest({ url: '/', remoteAddress: '::ffff:127.0.0.1' }))).toBe(
      true,
    )
  })

  it('treats non-loopback and forwarded requests as remote', () => {
    expect(isLoopbackRequest(fakeRequest({ url: '/', remoteAddress: '192.0.2.5' }))).toBe(false)
    for (const headers of [
      { 'x-forwarded-for': '203.0.113.7' },
      { forwarded: 'for=203.0.113.7' },
      { 'x-real-ip': '203.0.113.7' },
      { 'x-forwarded-host': 'public.example' },
      { 'x-forwarded-proto': 'https' },
    ]) {
      expect(
        isLoopbackRequest(fakeRequest({ url: '/', remoteAddress: '127.0.0.1', headers })),
      ).toBe(false)
    }
  })
})

describe('host-local page request', () => {
  it.each(['localhost:3080', '127.0.0.1:3080', '[::1]:3080'])(
    'accepts %s on a loopback socket',
    (host) => {
      expect(isDirectHostRequest(fakeRequest({ url: '/', headers: { host } }))).toBe(true)
    },
  )

  it('requires actual locality rather than trusting a loopback Host or the proxy socket alone', () => {
    const host = 'localhost:3080'
    for (const request of [
      fakeRequest({ url: '/' }),
      fakeRequest({ url: '/', headers: { host }, remoteAddress: '192.0.2.1' }),
      fakeRequest({ url: '/', headers: { host, origin: 'https://public.example.test' } }),
      fakeRequest({ url: '/', headers: { host, forwarded: 'for=192.0.2.1' } }),
      fakeRequest({ url: '/', headers: { host: 'public.example.test' } }),
      fakeRequest({ url: '/', headers: { host: '127.example.test' } }),
      fakeRequest({ url: '/', headers: { host: ':' } }),
    ]) {
      expect(isDirectHostRequest(request)).toBe(false)
    }
  })
})

describe('bounded body reader', () => {
  it('reassembles split UTF-8 and rejects incomplete text instead of changing the JSON', async () => {
    const bytes = Buffer.from('{"text":"中文🐋"}')
    const split = Readable.from([...bytes].map((byte) => Buffer.from([byte])))
    expect(await readBoundedBody(split as unknown as IncomingMessage)).toEqual({
      ok: true,
      text: '{"text":"中文🐋"}',
    })
    const invalid = Readable.from([
      Buffer.from('{"text":"'),
      Buffer.from([0xe6]),
      Buffer.from('"}'),
    ])
    expect(await readBoundedBody(invalid as unknown as IncomingMessage)).toEqual({
      ok: false,
      reason: 'unreadable',
    })
  })

  it('bounds total read time even when chunks keep arriving', async () => {
    vi.useFakeTimers()
    const req = new Readable({ read() {} }) as unknown as IncomingMessage
    try {
      const done = vi.fn()
      const pending = readBoundedBody(req).then(done)
      req.emit('data', Buffer.from('{'))
      vi.advanceTimersByTime(9_999)
      req.emit('data', Buffer.from(' '))
      expect(done).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      await Promise.resolve()
      expect(done).toHaveBeenCalledExactlyOnceWith({ ok: false, reason: 'unreadable' })
      expect(req.listenerCount('data')).toBe(0)
      req.emit('error', new Error('late transport error'))
      req.emit('close')
      await pending
      expect(req.listenerCount('error')).toBe(0)
      vi.runAllTimers()
      expect(done).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('handles an aborted request followed by a transport error and close', async () => {
    const req = fakeRequest({ url: '/' })
    const pending = readBoundedBody(req)
    req.emit('aborted')
    req.emit('error', new Error('connection reset'))
    req.emit('close')
    expect(await pending).toEqual({ ok: false, reason: 'unreadable' })
    expect(req.listenerCount('error')).toBe(0)
  })

  it('rejects a declared oversize without waiting for the first chunk', async () => {
    const req = fakeRequest({ url: '/', headers: { 'content-length': '5000' } })
    const result = readBoundedBody(req, 4096)
    expect(req.listenerCount('data')).toBe(0)
    await expect(result).resolves.toEqual({ ok: false, reason: 'too-large' })
  })

  it('counts actual bytes even when a smaller size is declared', async () => {
    const req = fakeRequest({ url: '/', headers: { 'content-length': '1' }, body: '🐋' })
    await expect(readBoundedBody(req, 3)).resolves.toEqual({ ok: false, reason: 'too-large' })
  })

  it('reads a body within the limit', async () => {
    const req = Readable.from([Buffer.from('{"a":1}')]) as unknown as IncomingMessage
    await expect(readBoundedBody(req, 64)).resolves.toEqual({ ok: true, text: '{"a":1}' })
  })

  it('drains an oversized body without destroying the stream', async () => {
    const stream = new Readable({ read() {} })
    stream.push(Buffer.alloc(64, 0x61))
    await expect(readBoundedBody(stream as unknown as IncomingMessage, 32)).resolves.toEqual({
      ok: false,
      reason: 'too-large',
    })
    expect(stream.destroyed).toBe(false)
    stream.destroy()
  })

  it('reports a broken stream as unreadable', async () => {
    const stream = new Readable({
      read() {
        this.destroy(new Error('boom'))
      },
    })
    await expect(readBoundedBody(stream as unknown as IncomingMessage, 64)).resolves.toEqual({
      ok: false,
      reason: 'unreadable',
    })
  })

  it('settles as unreadable when the request was already closed before reading', async () => {
    const aborted = Object.assign(new Readable({ read() {} }), { aborted: true })
    await expect(readBoundedBody(aborted as unknown as IncomingMessage, 64)).resolves.toEqual({
      ok: false,
      reason: 'unreadable',
    })

    const destroyed = new Readable({ read() {} })
    destroyed.destroy()
    await expect(readBoundedBody(destroyed as unknown as IncomingMessage, 64)).resolves.toEqual({
      ok: false,
      reason: 'unreadable',
    })

    const ended = Readable.from([])
    await new Promise<void>((resolve) => {
      ended.once('end', () => resolve())
      ended.resume()
    })
    expect(ended.readableEnded).toBe(true)
    await expect(readBoundedBody(ended as unknown as IncomingMessage, 64)).resolves.toEqual({
      ok: false,
      reason: 'unreadable',
    })
  })

  it('removes its error listener once the body read settles', async () => {
    const stream = new Readable({ read() {} })
    const before = stream.listenerCount('error')
    stream.push(Buffer.from('ok'))
    stream.push(null)
    await expect(readBoundedBody(stream as unknown as IncomingMessage, 64)).resolves.toEqual({
      ok: true,
      text: 'ok',
    })
    expect(stream.listenerCount('error')).toBe(before)

    const oversized = new Readable({ read() {} })
    const oversizedBefore = oversized.listenerCount('error')
    oversized.push(Buffer.alloc(64, 0x61))
    await expect(readBoundedBody(oversized as unknown as IncomingMessage, 32)).resolves.toEqual({
      ok: false,
      reason: 'too-large',
    })
    // While the rest of the body is being drained, the error listener must
    // remain attached so an error cannot become unhandled.
    expect(oversized.listenerCount('error')).toBeGreaterThan(oversizedBefore)
    const drained = new Promise<void>((resolve) => oversized.once('end', () => resolve()))
    oversized.push(null)
    await drained
    expect(oversized.listenerCount('error')).toBe(oversizedBefore)
    oversized.destroy()
  })
})
