// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEventStream, STREAM_IDLE_TIMEOUT_MS } from '../../src/client/event-stream.ts'

const hello =
  'event: hello\ndata: {"pageId":"p_0123456789abcdef","serverTimeMs":1,"deliverySeq":0}\n\n'
const ping = ': ping\n\n'
const check = `event: chatgpt-check\ndata: {"checkId":"${'a'.repeat(32)}"}\n\n`
const encoder = new TextEncoder()

async function reconnect() {
  vi.useFakeTimers()
  let sink: ReadableStreamDefaultController<Uint8Array>
  const fetchImpl = vi.fn<typeof fetch>(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            sink = controller
            controller.enqueue(encoder.encode(hello))
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  )
  fetchImpl.mockRejectedValueOnce(new Error('offline'))
  const stream = createEventStream({
    pageId: 'p_0123456789abcdef',
    window: new EventTarget() as Window,
    document: new EventTarget() as Document,
    fetchImpl,
    onDelivery: vi.fn(),
    onChatGptCheck: vi.fn(),
    retryDelaysMs: [1_000, 5_000],
  })
  stream.start()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(stream.connected).toBe(true)
  return {
    stream,
    fetchImpl,
    push: (chunk: string) => sink.enqueue(encoder.encode(chunk)),
    end: () => sink.close(),
  }
}

afterEach(() => vi.useRealTimers())

describe('notification stream health', () => {
  it('ignores a mismatched greeting and still accepts a legacy greeting', async () => {
    vi.useFakeTimers()
    const onHello = vi.fn()
    const wrong = hello.replace('"deliverySeq":0', '"deliverySeq":0,"streamSeq":2')
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      getReportSeq: () => 0,
      window: new EventTarget() as Window,
      document: new EventTarget() as Document,
      fetchImpl: async () =>
        new Response(wrong + hello.replace('"deliverySeq":0', '"deliverySeq":8'), {
          headers: { 'content-type': 'text/event-stream' },
        }),
      onDelivery: vi.fn(),
      onHello,
    })
    try {
      stream.start()
      await vi.advanceTimersByTimeAsync(1)
      expect(onHello).toHaveBeenCalledExactlyOnceWith({
        pageId: 'p_0123456789abcdef',
        serverTimeMs: 1,
        deliverySeq: 8,
      })
    } finally {
      stream.dispose()
    }
  })

  it.each([ping, check])('resets backoff after a complete live frame %j', async (frame) => {
    const t = await reconnect()
    try {
      await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS - 10)
      t.push(frame)
      await vi.advanceTimersByTimeAsync(100)
      expect(t.stream.connected).toBe(true)
      t.end()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(t.fetchImpl).toHaveBeenCalledTimes(3)
    } finally {
      t.stream.dispose()
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([': pi', '\n\n', 'event: deliver\ndata: {}\n\n', hello])(
    'does not extend the idle deadline or reset backoff for invalid traffic %j',
    async (chunk) => {
      const t = await reconnect()
      try {
        await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS - 10)
        t.push(chunk)
        await vi.advanceTimersByTimeAsync(10)
        expect(t.stream.connected).toBe(false)
        await vi.advanceTimersByTimeAsync(4_999)
        expect(t.fetchImpl).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(1)
        expect(t.fetchImpl).toHaveBeenCalledTimes(3)
      } finally {
        t.stream.dispose()
      }
    },
  )
})
