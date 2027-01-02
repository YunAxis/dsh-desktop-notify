// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PageRegistry } from '../../src/host/page-registry.ts'
import { SseHub } from '../../src/host/sse-channel.ts'
import type { Delivery } from '../../src/shared/contract.ts'
import { makePageId } from '../../src/shared/ids.ts'

class FakeResponse extends EventEmitter {
  statusCode = 0
  readonly headers = new Map<string, string>()
  readonly chunks: string[] = []
  writableEnded = false
  destroyed = false
  shouldBlock = false
  failWrites = false
  deferClose = false

  setHeader(name: string, value: string | number): this {
    this.headers.set(name.toLowerCase(), String(value))
    return this
  }

  write(chunk: string): boolean {
    if (this.destroyed || this.failWrites) throw new Error('socket write failed')
    this.chunks.push(chunk)
    return !this.shouldBlock
  }

  end(): void {
    this.writableEnded = true
    if (!this.deferClose) this.emit('close')
  }

  destroy(): void {
    this.destroyed = true
    if (!this.deferClose) this.emit('close')
  }
}

const pageId = makePageId(() => 0xab / 256)

function response(): FakeResponse & ServerResponse {
  return new FakeResponse() as FakeResponse & ServerResponse
}

function dataOf(frame: string): unknown {
  const line = frame.split('\n').find((candidate) => candidate.startsWith('data: '))
  if (line === undefined) throw new Error(`no data line in ${frame}`)
  return JSON.parse(line.slice('data: '.length))
}

function delivery(n: number): Delivery {
  return {
    deliveryId: `d_${String(n).padStart(16, '0')}`,
    target: { kind: 'session', sessionId: 'session-a' },
    title: 't',
    body: 'b',
    tag: `ddn:d_${String(n).padStart(16, '0')}`,
    createdAtMs: 1,
    deepLink: 'http://127.0.0.1:3080/#dsh-notify=session%3Asession-a',
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('SseHub', () => {
  it('opens with the protocol headers and a hello frame', () => {
    const hub = new SseHub({ now: () => 1234, pingMs: 60_000 })
    const res = response()
    hub.open(pageId, res)
    expect(res.statusCode).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-accel-buffering')).toBe('no')
    expect(res.chunks[0]).toContain('event: hello')
    expect(dataOf(res.chunks[0] as string)).toEqual({ pageId, serverTimeMs: 1234, deliverySeq: 0 })
    expect(hub.size).toBe(1)
    hub.closeAll('shutdown')
  })

  it('adds the optional startup request only when the host asks for a market report', () => {
    const hub = new SseHub({ now: () => 1234 })
    const res = response()
    hub.open(pageId, res, undefined, { startupMarket: true })
    try {
      expect(dataOf(res.chunks[0] as string)).toEqual({
        pageId,
        serverTimeMs: 1234,
        deliverySeq: 0,
        startupMarket: true,
      })
    } finally {
      hub.closeAll('shutdown')
    }
  })

  it('leases one opted-in stream for a ChatGPT check and invalidates it on replacement', () => {
    const hub = new SseHub()
    const old = response()
    const first = response()
    const second = response()
    const check = { checkId: 'a'.repeat(32) }
    hub.open('older-page', old)
    expect(hub.requestChatGptCheck(check)).toBeNull()
    hub.open(pageId, first, undefined, { chatGptPeerId: 'owner-a' })
    hub.open('other-page', second, undefined, { chatGptPeerId: 'owner-b' })
    try {
      const lease = hub.requestChatGptCheck(check)
      expect(lease).toMatchObject({ pageId, peerId: 'owner-a' })
      expect(lease?.isCurrent()).toBe(true)
      expect(first.chunks[1]).toContain('event: chatgpt-check')
      expect(dataOf(first.chunks[1] as string)).toEqual(check)
      expect(old.chunks).toHaveLength(1)
      expect(second.chunks).toHaveLength(1)
      expect(hub.deliverySeq).toBe(0)
      hub.open(pageId, response(), undefined, { chatGptPeerId: 'owner-a' })
      expect(lease?.isCurrent()).toBe(false)
    } finally {
      hub.closeAll('shutdown')
    }
  })

  it('does not queue a short-lived relogin check behind backpressure', () => {
    const hub = new SseHub()
    const blocked = response()
    const available = response()
    blocked.shouldBlock = true
    hub.open(pageId, blocked, undefined, { chatGptPeerId: 'owner' })
    hub.open('available-page', available, undefined, { chatGptPeerId: 'owner' })
    try {
      expect(hub.requestChatGptCheck({ checkId: 'a'.repeat(32) })?.pageId).toBe('available-page')
      blocked.shouldBlock = false
      blocked.emit('drain')
      expect(blocked.chunks).toHaveLength(1)
      expect(available.chunks[1]).toContain('event: chatgpt-check')
    } finally {
      hub.closeAll('shutdown')
    }
  })

  it('writes deliveries in order and advances the sequence', () => {
    const hub = new SseHub({ pingMs: 60_000 })
    const res = response()
    hub.open(pageId, res)
    expect(hub.send(pageId, delivery(1))).toBe(true)
    expect(hub.send(pageId, delivery(2))).toBe(true)
    expect(hub.deliverySeq).toBe(2)
    const delivered = res.chunks.filter((frame) => frame.includes('event: deliver'))
    expect(delivered).toHaveLength(2)
    expect(dataOf(delivered[0] as string)).toEqual(delivery(1))
    hub.closeAll('shutdown')
  })

  it('replaces a duplicate stream and ends the old one with bye', () => {
    const hub = new SseHub({ pingMs: 60_000 })
    const first = response()
    const second = response()
    const closed = vi.fn()
    hub.open(pageId, first, closed)
    hub.open(pageId, second)
    expect(closed).toHaveBeenCalledTimes(1)
    expect(first.chunks.some((frame) => frame.includes('event: bye'))).toBe(true)
    expect(first.writableEnded).toBe(true)
    expect(hub.size).toBe(1)
    hub.closeAll('shutdown')
    expect(second.chunks.some((frame) => frame.includes('event: bye'))).toBe(true)
  })

  it('refuses a blocked navigation instead of replaying it after desktop access can change', () => {
    const hub = new SseHub()
    const res = response()
    res.shouldBlock = true
    hub.open(pageId, res)
    const { target, deepLink } = delivery(1)
    const command = { clickId: 'c_0000000000000001', target, deepLink, atMs: 1 }
    try {
      expect(hub.sendNavigate(pageId, command)).toBe(false)
      res.shouldBlock = false
      res.emit('drain')
      expect(res.chunks).toHaveLength(1)
      expect(hub.sendNavigate(pageId, command)).toBe(true)
      expect(res.chunks[1]).toContain('event: navigate')
    } finally {
      hub.closeAll('shutdown')
    }
  })

  it('fails closed per item if delayed checks throw or return an oversized replacement', () => {
    const hub = new SseHub()
    const res = response()
    res.shouldBlock = true
    hub.open(pageId, res)
    try {
      const rejected = vi.fn()
      const written = vi.fn()
      hub.sendDelivery(pageId, delivery(1), {
        onWritten: rejected,
        refresh: () => {
          throw new Error('unavailable')
        },
      })
      hub.sendDelivery(pageId, delivery(2), {
        onWritten: rejected,
        refresh: () => ({ ...delivery(2), body: 'x'.repeat(40_000) }),
      })
      hub.sendDelivery(pageId, delivery(3), { onWritten: written, refresh: () => delivery(3) })
      expect(written).not.toHaveBeenCalled()
      res.shouldBlock = false
      res.emit('drain')
      expect(rejected).not.toHaveBeenCalled()
      expect(written).toHaveBeenCalledOnce()
      expect(res.chunks).toHaveLength(2)
      expect(dataOf(res.chunks[1] as string)).toEqual(delivery(3))
      expect(hub.dropped).toBe(2)
    } finally {
      hub.closeAll('shutdown')
    }
  })

  it('counts the frame being flushed as well as the tail when drain hits a broken socket', () => {
    const hub = new SseHub()
    const res = response()
    res.shouldBlock = true
    hub.open(pageId, res)
    hub.send(pageId, delivery(1))
    hub.send(pageId, delivery(2))
    res.failWrites = true
    res.emit('drain')
    expect(hub.size).toBe(0)
    expect(hub.dropped).toBe(2)
  })

  it('buffers bounded frames under backpressure and refuses the overflow', () => {
    const hub = new SseHub({ pingMs: 60_000, queueDepth: 2 })
    const res = response()
    res.shouldBlock = true
    hub.open(pageId, res)
    expect(hub.send(pageId, delivery(1))).toBe(true)
    expect(hub.send(pageId, delivery(2))).toBe(true)
    // The frame that would overflow the queue is refused, so the caller can
    // count it as a dropped delivery instead of losing a queued one quietly.
    expect(hub.send(pageId, delivery(3))).toBe(false)
    expect(hub.dropped).toBe(1)
    expect(hub.deliverySeq).toBe(2)
    res.shouldBlock = false
    res.emit('drain')
    const delivered = res.chunks.filter((frame) => frame.includes('event: deliver'))
    expect(delivered).toHaveLength(2)
    expect(dataOf(delivered[0] as string)).toEqual(delivery(1))
    expect(dataOf(delivered[1] as string)).toEqual(delivery(2))
    hub.closeAll('shutdown')
  })

  it('refuses a delivery for a page with no stream', () => {
    const hub = new SseHub({ pingMs: 60_000 })
    expect(hub.send(pageId, delivery(1))).toBe(false)
  })

  it('distinguishes a missing stream from queue overflow and an oversized frame', () => {
    const hub = new SseHub({ pingMs: 60_000, queueDepth: 1 })
    expect(hub.sendDelivery(pageId, delivery(1))).toBe('missing')
    const res = response()
    res.shouldBlock = true
    hub.open(pageId, res)
    expect(hub.sendDelivery(pageId, delivery(1))).toBe('sent')
    expect(hub.sendDelivery(pageId, delivery(2))).toBe('backpressure')
    const huge = { ...delivery(3), title: 'x'.repeat(40_000) }
    expect(hub.sendDelivery(pageId, huge)).toBe('too-large')
    hub.closeAll('shutdown')
  })

  it('writes one keepalive comment per interval and stops after close', () => {
    vi.useFakeTimers()
    const hub = new SseHub({ pingMs: 1_000 })
    const res = response()
    hub.open(pageId, res)
    const before = res.chunks.length
    vi.advanceTimersByTime(1_000)
    expect(res.chunks.slice(before)).toEqual([': ping\n\n'])
    hub.closeAll('shutdown')
    const afterClose = res.chunks.length
    vi.advanceTimersByTime(5_000)
    expect(res.chunks).toHaveLength(afterClose)
  })

  it('skips the keepalive while the socket is applying backpressure', () => {
    vi.useFakeTimers()
    const hub = new SseHub({ pingMs: 1_000, queueDepth: 1 })
    const res = response()
    res.shouldBlock = true
    hub.open(pageId, res)
    const before = res.chunks.length
    vi.advanceTimersByTime(1_000)
    // The ping is neither written nor queued: it must not push a delivery out.
    expect(res.chunks).toHaveLength(before)
    expect(hub.dropped).toBe(0)
    res.shouldBlock = false
    res.emit('drain')
    vi.advanceTimersByTime(1_000)
    expect(res.chunks.at(-1)).toBe(': ping\n\n')
    hub.closeAll('shutdown')
  })

  it('invalidates a failed write before the socket emits close', () => {
    vi.useFakeTimers()
    const hub = new SseHub()
    const res = response()
    const closed = vi.fn()
    res.deferClose = true
    hub.open(pageId, res, closed)
    res.failWrites = true

    expect(hub.sendDelivery(pageId, delivery(1))).toBe('missing')
    expect(res.destroyed).toBe(true)
    expect(hub.size).toBe(0)
    expect(closed).toHaveBeenCalledTimes(1)
    expect(res.listenerCount('drain')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    res.emit('close')
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it('reclaims page capacity when a blocked sink does not drain', () => {
    vi.useFakeTimers()
    const registry = new PageRegistry({ now: Date.now, maxPages: 1 })
    const hub = new SseHub({ pingMs: 60_000, blockTimeoutMs: 5_000 })
    const res = response()
    const nextPageId = makePageId(() => 0xcd / 256)
    const closed = vi.fn(() => registry.detach(pageId))
    expect(registry.attach(pageId)).toBe(true)
    hub.open(pageId, res, closed)
    res.shouldBlock = true
    expect(hub.sendDelivery(pageId, delivery(1))).toBe('sent')
    expect(hub.sendDelivery(pageId, delivery(2))).toBe('sent')

    vi.advanceTimersByTime(4_999)
    expect(registry.attach(nextPageId)).toBe(false)
    vi.advanceTimersByTime(1)
    expect(res.destroyed).toBe(true)
    expect(hub.size).toBe(0)
    expect(hub.dropped).toBe(1)
    expect(closed).toHaveBeenCalledTimes(1)
    expect(registry.attach(nextPageId)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels the stall deadline after a successful drain', () => {
    vi.useFakeTimers()
    const hub = new SseHub({ pingMs: 60_000, blockTimeoutMs: 5_000 })
    const res = response()
    res.shouldBlock = true
    hub.open(pageId, res)
    expect(hub.sendDelivery(pageId, delivery(1))).toBe('sent')

    vi.advanceTimersByTime(4_000)
    res.shouldBlock = false
    res.emit('drain')
    vi.advanceTimersByTime(4_000)
    expect(res.destroyed).toBe(false)
    expect(hub.size).toBe(1)
    expect(res.chunks.filter((chunk) => chunk.includes('event: deliver'))).toHaveLength(1)
    hub.closeAll('shutdown')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('destroys a blocked replacement and leaves the newer stream in place', () => {
    vi.useFakeTimers()
    const hub = new SseHub()
    const first = response()
    const second = response()
    const closed = vi.fn()
    first.deferClose = true
    first.shouldBlock = true
    hub.open(pageId, first, closed)
    hub.open(pageId, second)

    expect(first.destroyed).toBe(true)
    expect(first.chunks.some((chunk) => chunk.includes('event: bye'))).toBe(false)
    first.emit('close')
    vi.advanceTimersByTime(90_000)
    expect(closed).toHaveBeenCalledTimes(1)
    expect(hub.size).toBe(1)
    expect(hub.sendDelivery(pageId, delivery(1))).toBe('sent')
    hub.closeAll('shutdown')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('detaches when the socket closes', () => {
    const hub = new SseHub({ pingMs: 60_000 })
    const res = response()
    const closed = vi.fn()
    hub.open(pageId, res, closed)
    res.destroy()
    expect(hub.size).toBe(0)
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it('reports a browser delivery only after the frame is written', () => {
    const hub = new SseHub({ pingMs: 60_000, queueDepth: 2 })
    const res = response()
    hub.open(pageId, res)
    const written = vi.fn()
    expect(hub.sendDelivery(pageId, delivery(1), { onWritten: written })).toBe('sent')
    expect(written).toHaveBeenCalledTimes(1)

    res.shouldBlock = true
    const accepted = vi.fn()
    expect(hub.sendDelivery(pageId, delivery(2), { onWritten: accepted })).toBe('sent')
    expect(accepted).toHaveBeenCalledTimes(1)
    const queued = vi.fn()
    expect(hub.sendDelivery(pageId, delivery(3), { onWritten: queued })).toBe('sent')
    expect(queued).not.toHaveBeenCalled()
    res.shouldBlock = false
    res.emit('drain')
    expect(queued).toHaveBeenCalledTimes(1)
    hub.closeAll('shutdown')
  })

  it('does not report a queued delivery that is discarded before it is written', () => {
    const hub = new SseHub({ pingMs: 60_000, queueDepth: 2 })
    const res = response()
    res.shouldBlock = true
    hub.open(pageId, res)
    expect(hub.sendDelivery(pageId, delivery(0))).toBe('sent')
    const queued = vi.fn()
    expect(hub.sendDelivery(pageId, delivery(1), { onWritten: queued })).toBe('sent')
    hub.closeAll('shutdown')
    expect(queued).not.toHaveBeenCalled()
  })

  it('keeps a written delivery successful when the report callback throws', () => {
    const hub = new SseHub({ pingMs: 60_000 })
    const res = response()
    hub.open(pageId, res)
    expect(
      hub.sendDelivery(pageId, delivery(1), {
        onWritten: () => {
          throw new Error('listener failed')
        },
      }),
    ).toBe('sent')
    expect(res.chunks.some((frame) => frame.includes('event: deliver'))).toBe(true)
    hub.closeAll('shutdown')
  })
})
