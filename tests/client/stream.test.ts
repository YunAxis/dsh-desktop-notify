// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it, vi } from 'vitest'
import {
  createEventStream,
  createSseParser,
  parseDelivery,
  parseNavigate,
  type SseMessage,
  STREAM_IDLE_TIMEOUT_MS,
  STREAM_START_TIMEOUT_MS,
} from '../../src/client/event-stream.ts'
import type { Delivery } from '../../src/shared/contract.ts'

class FakeTarget {
  private readonly listeners = new Map<string, Set<() => void>>()

  addEventListener(type: string, listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener()
  }

  count(type: string): number {
    return this.listeners.get(type)?.size ?? 0
  }
}

class FakeDocument extends FakeTarget {
  visibilityState: 'visible' | 'hidden' = 'visible'
}

class FakeWindow extends FakeTarget {}

const encoder = new TextEncoder()
const SSE_HEADERS = { 'content-type': 'text/event-stream; charset=utf-8' }
const GREETING =
  'event: hello\ndata: {"pageId":"p_0123456789abcdef","serverTimeMs":1,"deliverySeq":0}\n\n'

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

function validDelivery(): Delivery {
  return {
    deliveryId: 'd_0123456789abcdef',
    target: { kind: 'session', sessionId: 'session-a' },
    title: '标题',
    body: '正文',
    tag: 'ddn:d_0123456789abcdef',
    createdAtMs: 1,
    deepLink: 'http://127.0.0.1:3080/#dsh-notify=session%3Asession-a',
  }
}

describe('createSseParser', () => {
  it('parses events split across chunks and ignores comments', () => {
    const messages: SseMessage[] = []
    const parser = createSseParser((message) => messages.push(message))
    parser.push(encoder.encode(': ping\n\n'))
    parser.push(encoder.encode('event: del'))
    parser.push(encoder.encode('iver\ndata: {"a":1}\n\n'))
    parser.push(encoder.encode('data: line-one\ndata: line-two\n\n'))
    expect(messages).toEqual([
      { event: 'deliver', data: '{"a":1}' },
      { event: 'message', data: 'line-one\nline-two' },
    ])
  })

  it('treats CRLF as a frame boundary', () => {
    const messages: SseMessage[] = []
    createSseParser((message) => messages.push(message)).push(
      encoder.encode('event: x\r\ndata: 1\r\n\r\n'),
    )
    expect(messages).toEqual([{ event: 'x', data: '1' }])
  })

  it('accepts split CRLF, bare CR, and split UTF-8 without changing fields', () => {
    const messages: SseMessage[] = []
    const parser = createSseParser((message) => messages.push(message))
    const bytes = encoder.encode('\uFEFFevent: notice\r\ndata: 消息\r\n\r\ndata: one\r\r')
    for (const byte of bytes) parser.push(Uint8Array.of(byte))
    expect(messages).toEqual([
      { event: 'notice', data: '消息' },
      { event: 'message', data: 'one' },
    ])
  })

  it('enforces the host frame bytes even across segments, excluding following frames', () => {
    const messages: SseMessage[] = []
    const parser = createSseParser((message) => messages.push(message))
    const cap = 32 * 1024
    const overhead = 'data: \n\n'.length
    const text = 'é'.repeat((cap - overhead) / 2)
    const boundary = encoder.encode(`data: ${text}\n\n`)
    expect(boundary.length).toBe(cap)
    parser.push(boundary)
    parser.push(encoder.encode('data: next\n\n'))
    expect(messages).toEqual([
      { event: 'message', data: text },
      { event: 'message', data: 'next' },
    ])
    parser.push(encoder.encode('data: '))
    expect(() => parser.push(encoder.encode('é'.repeat(cap / 2)))).toThrow(RangeError)
    expect(messages).toHaveLength(2)
  })

  it('bounds the number of lines in a single event', () => {
    const onMessage = vi.fn()
    const parser = createSseParser(onMessage)
    expect(() => parser.push(encoder.encode('data:\n'.repeat(1024)))).toThrow(RangeError)
    expect(onMessage).not.toHaveBeenCalled()
  })

  it('dispatches keepalives and data without decoding literal empty delimiters', () => {
    const messages: SseMessage[] = []
    const ping = vi.fn()
    const parser = createSseParser((message) => messages.push(message), ping)
    const decode = vi.spyOn(TextDecoder.prototype, 'decode')
    try {
      parser.push(encoder.encode(': ping\n\n'))
      parser.push(encoder.encode(': keepalive\n\n'))
      // Only the comment-only frames count as pings; an empty data field still dispatches.
      parser.push(encoder.encode(': note\nevent: deliver\ndata: {}\n\ndata:\n\n'))
      expect(decode).toHaveBeenCalledTimes(6)
    } finally {
      decode.mockRestore()
    }
    expect(ping).toHaveBeenCalledTimes(2)
    expect(messages).toEqual([
      { event: 'deliver', data: '{}' },
      { event: 'message', data: '' },
    ])
  })
})

describe('parseDelivery', () => {
  it('accepts a complete delivery', () => {
    const delivery = validDelivery()
    expect(parseDelivery(delivery)).toEqual(delivery)
  })

  it('uses the shared encoded wire budget for URL targets', () => {
    const fits = `https://example.com/${'你'.repeat(300)}`
    expect(
      parseDelivery({ ...validDelivery(), target: { kind: 'url', url: fits } })?.target,
    ).toEqual({ kind: 'url', url: fits })
    const tooWide = `https://example.com/${'你'.repeat(500)}`
    expect(parseDelivery({ ...validDelivery(), target: { kind: 'url', url: tooWide } })).toBeNull()
  })

  it('rejects a missing field and a malformed target', () => {
    const withoutTitle = { ...validDelivery() } as Record<string, unknown>
    delete withoutTitle.title
    expect(parseDelivery(withoutTitle)).toBeNull()
    expect(
      parseDelivery({ ...validDelivery(), target: { kind: 'session', sessionId: 'bad id' } }),
    ).toBeNull()
    expect(
      parseDelivery({ ...validDelivery(), target: { kind: 'url', url: 'javascript:alert(1)' } }),
    ).toBeNull()
  })
})

describe('wire navigation', () => {
  it('retains the fixed ChatGPT detail target in deliveries and navigation commands', () => {
    const target = { kind: 'page', page: 'dsh-chatgpt-sub' } as const
    const deepLink = 'https://example.test/#dsh-notify=page%3Adsh-chatgpt-sub'
    const delivery = { ...validDelivery(), target, deepLink }
    const command = { clickId: 'c_0123456789abcdef', atMs: 1, target, deepLink }
    expect(parseDelivery(delivery)).toEqual(delivery)
    expect(parseNavigate(command)).toEqual(command)
    expect(parseNavigate({ ...command, target: { kind: 'page', page: 'other-plugin' } })).toBeNull()
  })

  it('accepts only the internal targets the host puts on a navigation stream', () => {
    const command = {
      clickId: 'c_0123456789abcdef',
      atMs: 1,
      deepLink: validDelivery().deepLink,
      target: { kind: 'page', page: 'plugins' },
    }
    expect(parseNavigate(command)).toEqual(command)
    expect(parseNavigate({ ...command, clickId: 'invalid' })).toBeNull()
    expect(
      parseNavigate({ ...command, target: { kind: 'url', url: 'https://docs.example.test/' } }),
    ).toBeNull()
    expect(parseDelivery({ ...validDelivery(), tag: 'other-plugin' })).toBeNull()
  })
})

describe('createEventStream', () => {
  it('retires the old page on a replacement conflict before hello', async () => {
    vi.useFakeTimers()
    const window = new FakeWindow()
    const onBye = vi.fn()
    const onDenied = vi.fn()
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { type: 'https://github.com/YunAxis/dsh-desktop-notify/problems/stream-replaced' },
        { status: 409, headers: { 'content-type': 'application/problem+json; charset=utf-8' } },
      ),
    )
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      document: new FakeDocument() as unknown as Document,
      window: window as unknown as Window,
      fetchImpl,
      onBye,
      onDenied,
      onDelivery: vi.fn(),
    })
    try {
      stream.start()
      await vi.advanceTimersByTimeAsync(10_000)
      window.emit('online')
      stream.reconnect()
      expect(fetchImpl).toHaveBeenCalledOnce()
      expect(onBye).toHaveBeenCalledExactlyOnceWith('replaced')
      expect(onDenied).not.toHaveBeenCalled()
    } finally {
      stream.dispose()
      vi.useRealTimers()
    }
  })

  it('claims valid deliveries and native commands only once across batches and reconnects', async () => {
    vi.useFakeTimers()
    const onDelivery = vi.fn()
    const onNavigate = vi.fn()
    const delivery = validDelivery()
    const command = {
      clickId: 'c_0123456789abcdef',
      target: delivery.target,
      deepLink: '',
      atMs: 1,
    }
    const frames = (target: unknown) =>
      `event: deliver\ndata: ${JSON.stringify({ ...delivery, target })}\n\nevent: navigate\ndata: ${JSON.stringify({ ...command, target })}\n\n`
    const batch = frames(delivery.target)
    const fetchImpl = vi.fn(
      async () =>
        new Response(streamOf(GREETING, frames({ kind: 'bad' }), batch, batch), {
          headers: SSE_HEADERS,
        }),
    )
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      document: new FakeDocument() as unknown as Document,
      window: new FakeWindow() as unknown as Window,
      fetchImpl,
      onDelivery,
      onNavigate,
    })
    try {
      stream.start()
      await vi.advanceTimersByTimeAsync(1100)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      expect(onDelivery).toHaveBeenCalledExactlyOnceWith(delivery)
      expect(onNavigate).toHaveBeenCalledExactlyOnceWith(command)
    } finally {
      stream.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['replaced', 'shutdown'])(
    'ignores keepalives and %s before a matching hello',
    async (reason) => {
      const onBye = vi.fn()
      const onPing = vi.fn()
      const onHello = vi.fn()
      const stream = createEventStream({
        pageId: 'p_0123456789abcdef',
        document: new FakeDocument() as unknown as Document,
        window: new FakeWindow() as unknown as Window,
        fetchImpl: async () =>
          new Response(
            streamOf(
              GREETING.replace('p_0123456789abcdef', 'p_1111111111111111'),
              `: ping\n\nevent: bye\ndata: ${JSON.stringify({ reason })}\n\n`,
              GREETING,
            ),
            { headers: SSE_HEADERS },
          ),
        onHello,
        onBye,
        onPing,
        onDelivery: vi.fn(),
      })
      stream.start()
      try {
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(onPing).not.toHaveBeenCalled()
        expect(onBye).not.toHaveBeenCalled()
        expect(onHello).toHaveBeenCalledOnce()
      } finally {
        stream.dispose()
      }
    },
  )

  it('ignores delivery and navigation until hello matches the requested page', async () => {
    const pageId = 'p_0123456789abcdef'
    const onDelivery = vi.fn()
    const onNavigate = vi.fn()
    const delivery = validDelivery()
    const command = {
      clickId: 'c_0123456789abcdef',
      target: delivery.target,
      deepLink: '',
      atMs: 1,
    }
    const messages = `event: deliver\ndata: ${JSON.stringify(delivery)}\n\nevent: navigate\ndata: ${JSON.stringify(command)}\n\n`
    const hello = (id: string) =>
      `event: hello\ndata: ${JSON.stringify({ pageId: id, serverTimeMs: 1, deliverySeq: 0 })}\n\n`
    const stream = createEventStream({
      pageId,
      document: new FakeDocument() as unknown as Document,
      window: new FakeWindow() as unknown as Window,
      fetchImpl: async () =>
        new Response(streamOf(hello('p_1111111111111111'), messages, hello(pageId), messages), {
          headers: SSE_HEADERS,
        }),
      onDelivery,
      onNavigate,
    })
    stream.start()
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(onDelivery).toHaveBeenCalledExactlyOnceWith(delivery)
      expect(onNavigate).toHaveBeenCalledExactlyOnceWith(command)
    } finally {
      stream.dispose()
    }
  })

  it('lets the desktop renderer repeat a lost receipt while deduplicating ordinary navigation', async () => {
    const pageId = 'p_0123456789abcdef'
    const onNavigate = vi.fn()
    const base = {
      clickId: 'c_0123456789abcdef',
      target: { kind: 'session', sessionId: 'session-a' },
      deepLink: '',
      atMs: 1,
    }
    const desktop = { ...base, clickId: 'c_a123456789abcdef', deliveryId: 'd_0123456789abcdef' }
    const messages = [base, base, desktop, desktop, { ...desktop, deliveryId: 'invalid' }]
      .map((command) => `event: navigate\ndata: ${JSON.stringify(command)}\n\n`)
      .join('')
    const hello = `event: hello\ndata: ${JSON.stringify({ pageId, serverTimeMs: 1, deliverySeq: 0 })}\n\n`
    const stream = createEventStream({
      pageId,
      document: new FakeDocument() as unknown as Document,
      window: new FakeWindow() as unknown as Window,
      fetchImpl: async () => new Response(streamOf(hello, messages), { headers: SSE_HEADERS }),
      onDelivery: vi.fn(),
      onNavigate,
    })
    stream.start()
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(onNavigate.mock.calls.map(([c]) => c)).toEqual([base, desktop, desktop])
    } finally {
      stream.dispose()
    }
  })

  it('limits experimental clicks to greeted streams with one valid marker and an internal target', async () => {
    const receive = vi.fn()
    const mark = { marker: 'a'.repeat(32), step: 'mark', atMs: 100 }
    const open = { ...mark, step: 'open', target: { kind: 'session', sessionId: 'test' } }
    const frame = (value: unknown) => `event: native-jump\ndata: ${JSON.stringify(value)}\n\n`
    const frames =
      frame(mark) +
      GREETING +
      frame({ ...mark, marker: 'bad' }) +
      frame(mark) +
      frame(mark) +
      frame({ ...open, target: { kind: 'url', url: 'https://example.org/' } }) +
      frame({ ...open, target: { kind: 'page', page: 'settings-plugins' } }) +
      frame(open)
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(streamOf(frames), { headers: SSE_HEADERS }),
    )
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      getReportSeq: () => 1,
      fetchImpl,
      document: new FakeDocument() as unknown as Document,
      window: new FakeWindow() as unknown as Window,
      nativeJump: { browser: 'firefox', receive },
      onDelivery: vi.fn(),
    })
    stream.start()
    try {
      await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(2))
      expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('nativeJump=firefox')
      expect(receive.mock.calls.map((c) => c[0])).toEqual([mark, open])
      expect(receive.mock.calls[0]?.[1]).toBe(receive.mock.calls[1]?.[1])
    } finally {
      stream.dispose()
    }
  })

  it('negotiates checks, requires a valid hello and cancels a check with its stream', async () => {
    const pageId = 'p_0123456789abcdef'
    const check = { checkId: 'b'.repeat(32) }
    const onChatGptCheck = vi.fn<(payload: { checkId: string }, signal: AbortSignal) => void>()
    const checkFrame = `event: chatgpt-check\ndata: ${JSON.stringify(check)}\n\n`
    const frames =
      checkFrame +
      `event: hello\ndata: ${JSON.stringify({ pageId, serverTimeMs: 100, deliverySeq: 0 })}\n\n` +
      'event: chatgpt-check\ndata: {"checkId":"bad"}\n\n' +
      checkFrame +
      checkFrame
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(frames))
            },
          }),
          { headers: SSE_HEADERS },
        ),
    )
    const stream = createEventStream({
      pageId,
      fetchImpl,
      document: new FakeDocument() as unknown as Document,
      window: new FakeWindow() as unknown as Window,
      onDelivery: vi.fn(),
      onChatGptCheck,
    })
    stream.start()
    try {
      await vi.waitFor(() => expect(onChatGptCheck).toHaveBeenCalledTimes(1))
      expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('chatgptRelogin=1')
      expect(onChatGptCheck.mock.calls[0]?.[0]).toEqual(check)
      expect(onChatGptCheck.mock.calls[0]?.[1].aborted).toBe(false)
    } finally {
      stream.dispose()
    }
    expect(onChatGptCheck.mock.calls[0]?.[1].aborted).toBe(true)
  })

  it.each(['wrong MIME', 'redirect'])(
    'cancels a response with %s before opening the stream',
    async (reason) => {
      const cancelled = vi.fn()
      const states = vi.fn()
      const fetchImpl = vi.fn(async () => {
        const answer = new Response(new ReadableStream({ cancel: cancelled }), {
          headers: reason === 'redirect' ? SSE_HEADERS : { 'content-type': 'text/html' },
        })
        return Object.defineProperty(answer, 'redirected', { value: reason === 'redirect' })
      })
      const stream = createEventStream({
        pageId: 'p_0123456789abcdef',
        fetchImpl,
        document: new FakeDocument() as unknown as Document,
        window: new FakeWindow() as unknown as Window,
        onDelivery: vi.fn(),
        onState: states,
      })
      stream.start()
      try {
        await vi.waitFor(() => expect(cancelled).toHaveBeenCalledTimes(1))
        expect(states).toHaveBeenCalledExactlyOnceWith('closed')
      } finally {
        stream.dispose()
      }
    },
  )

  it.each([401, 403])(
    'retires local notifications once on authorization loss (%i)',
    async (status) => {
      vi.useFakeTimers()
      const onDenied = vi.fn()
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status }))
      const stream = createEventStream({
        pageId: 'p_0123456789abcdef',
        fetchImpl,
        onDenied,
        document: new FakeDocument() as unknown as Document,
        window: new FakeWindow() as unknown as Window,
        onDelivery: vi.fn(),
      })
      try {
        stream.start()
        await vi.advanceTimersByTimeAsync(65000)
        expect(onDenied).toHaveBeenCalledOnce()
        expect(fetchImpl).toHaveBeenCalledOnce()
      } finally {
        stream.dispose()
        vi.useRealTimers()
      }
    },
  )

  it('takes a fresh report sequence once per connection attempt', async () => {
    vi.useFakeTimers()
    let reportSeq = 2
    const getReportSeq = vi.fn(() => reportSeq)
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      getReportSeq,
      fetchImpl,
      document: new FakeDocument() as unknown as Document,
      window: new FakeWindow() as unknown as Window,
      onDelivery: vi.fn(),
    })
    stream.start()
    try {
      expect(getReportSeq).toHaveBeenCalledOnce()
      expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('&seq=1&reportAfter=2')
      reportSeq = 9
      await vi.advanceTimersByTimeAsync(1_000)
      expect(getReportSeq).toHaveBeenCalledTimes(2)
      expect(String(fetchImpl.mock.calls[1]?.[0])).toContain('&seq=2&reportAfter=9')
    } finally {
      stream.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['headers', 'first bytes', 'matching hello'] as const)(
    'bounds the wait for %s and reconnects',
    async (stall) => {
      vi.useFakeTimers()
      const cancelled = vi.fn()
      const states = vi.fn()
      const body = new ReadableStream({
        start(controller) {
          if (stall === 'matching hello') {
            controller.enqueue(
              encoder.encode(GREETING.replace('p_0123456789abcdef', 'p_1111111111111111')),
            )
            controller.enqueue(encoder.encode(': ping\n\n'))
          }
        },
        cancel: cancelled,
      })
      let signal: AbortSignal | null | undefined
      const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal
        if (stall !== 'headers' && fetchImpl.mock.calls.length === 1) {
          return Promise.resolve(new Response(body, { headers: SSE_HEADERS }))
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), {
            once: true,
          })
        })
      })
      const stream = createEventStream({
        pageId: 'p_0123456789abcdef',
        fetchImpl,
        document: new FakeDocument() as unknown as Document,
        window: new FakeWindow() as unknown as Window,
        onDelivery: vi.fn(),
        onState: states,
        retryDelayMs: 1_000,
      })
      stream.start()
      try {
        await vi.advanceTimersByTimeAsync(STREAM_START_TIMEOUT_MS - 1)
        expect(signal?.aborted).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        expect(signal?.aborted).toBe(true)
        if (stall !== 'headers') expect(cancelled).toHaveBeenCalledOnce()
        expect(states).toHaveBeenCalledExactlyOnceWith('closed')
        expect(body.locked).toBe(false)
        await vi.advanceTimersByTimeAsync(1_000)
        expect(fetchImpl).toHaveBeenCalledTimes(2)
      } finally {
        stream.dispose()
        vi.useRealTimers()
      }
    },
  )

  it('disposes the body and releases its lock when the host sends a terminal frame', async () => {
    const cancelled = vi.fn()
    const delivery = vi.fn()
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            [
              GREETING,
              'event: bye\ndata: {"reason":"shutdown"}\n\n',
              `event: deliver\ndata: ${JSON.stringify(validDelivery())}\n\n`,
            ].join(''),
          ),
        )
      },
      cancel: cancelled,
    })
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      fetchImpl: async () => new Response(body, { headers: SSE_HEADERS }),
      document: new FakeDocument() as unknown as Document,
      window: new FakeWindow() as unknown as Window,
      onDelivery: delivery,
    })
    stream.start()
    try {
      await vi.waitFor(() => expect(cancelled).toHaveBeenCalledTimes(1))
      expect(delivery).not.toHaveBeenCalled()
      expect(body.locked).toBe(false)
    } finally {
      stream.dispose()
    }
  })

  it('delivers frames, reports state, and disposes', async () => {
    const document = new FakeDocument()
    const window = new FakeWindow()
    const deliveries: Delivery[] = []
    const hello = vi.fn()
    const states: string[] = []
    const fetchImpl = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(
          streamOf(
            `event: hello\ndata: {"pageId":"p_0123456789abcdef","serverTimeMs":1,"deliverySeq":0}\n\n`,
            `event: deliver\ndata: ${JSON.stringify(validDelivery())}\n\n`,
          ),
          { status: 200, headers: SSE_HEADERS },
        ),
    )

    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      document: document as unknown as Document,
      window: window as unknown as Window,
      onDelivery: (delivery) => deliveries.push(delivery),
      onHello: hello,
      onState: (state) => states.push(state),
      retryDelayMs: 60_000,
    })
    stream.start()

    await vi.waitFor(() => {
      expect(deliveries).toHaveLength(1)
      expect(states).toContain('open')
    })
    expect(hello).toHaveBeenCalledTimes(1)
    expect(deliveries[0]).toEqual(validDelivery())
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('pageId=p_0123456789abcdef')
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({
      mode: 'same-origin',
      redirect: 'error',
      referrerPolicy: 'origin',
    })

    stream.dispose()
  })

  it.each([undefined, false, 'true', true])(
    'validates a single hello with startupMarket %s and ignores an unknown bye reason',
    async (startupMarket) => {
      const onHello = vi.fn()
      const onBye = vi.fn()
      const onDelivery = vi.fn()
      const hello = { pageId: 'p_0123456789abcdef', serverTimeMs: 1, deliverySeq: 0 }
      const greeting = `event: hello\ndata: ${JSON.stringify({ ...hello, startupMarket })}\n\n`
      const stream = createEventStream({
        pageId: hello.pageId,
        document: new FakeDocument() as unknown as Document,
        window: new FakeWindow() as unknown as Window,
        fetchImpl: async () =>
          new Response(
            streamOf(
              'event: hello\ndata: {"pageId":"unknown"}\n\n',
              greeting,
              greeting,
              'event: bye\ndata: {"reason":"unknown"}\n\n',
              `event: deliver\ndata: ${JSON.stringify(validDelivery())}\n\n`,
            ),
            { headers: SSE_HEADERS },
          ),
        onHello,
        onBye,
        onDelivery,
      })
      stream.start()
      try {
        await vi.waitFor(() => expect(onDelivery).toHaveBeenCalledOnce())
        expect(onHello).toHaveBeenCalledExactlyOnceWith(
          startupMarket === true ? { ...hello, startupMarket: true } : hello,
        )
        expect(onBye).not.toHaveBeenCalled()
      } finally {
        stream.dispose()
      }
    },
  )

  it('forwards a keepalive frame to the page', async () => {
    const ping = vi.fn()
    const fetchImpl = vi.fn(
      async () =>
        new Response(streamOf(GREETING, ': ping\n\nevent: bye\ndata: {"reason":"shutdown"}\n\n'), {
          status: 200,
          headers: SSE_HEADERS,
        }),
    )
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      document: new FakeDocument() as unknown as Document,
      window: new FakeWindow() as unknown as Window,
      onDelivery: () => undefined,
      onPing: ping,
      retryDelayMs: 60_000,
    })
    stream.start()
    await vi.waitFor(() => {
      expect(ping).toHaveBeenCalledTimes(1)
    })
    stream.dispose()
  })

  it('reconnects after a shutdown bye once the host comes back', async () => {
    let calls = 0
    const fetchImpl = vi.fn(async () => {
      calls += 1
      if (calls === 1) {
        return new Response(streamOf(GREETING, 'event: bye\ndata: {"reason":"shutdown"}\n\n'), {
          status: 200,
          headers: SSE_HEADERS,
        })
      }
      return new Response(
        streamOf(
          'event: hello\ndata: {"pageId":"p_0123456789abcdef","serverTimeMs":1,"deliverySeq":0}\n\n',
        ),
        { status: 200, headers: SSE_HEADERS },
      )
    })
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      document: new FakeDocument() as unknown as Document,
      window: new FakeWindow() as unknown as Window,
      onDelivery: () => undefined,
      retryDelayMs: 5,
    })
    stream.start()
    await vi.waitFor(
      () => {
        expect(fetchImpl).toHaveBeenCalledTimes(2)
      },
      { timeout: 3_000 },
    )
    stream.dispose()
  })

  it('does not retry after a replacement bye', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(streamOf(GREETING, 'event: bye\ndata: {"reason":"replaced"}\n\n'), {
          status: 200,
          headers: SSE_HEADERS,
        }),
    )
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      document: new FakeDocument() as unknown as Document,
      window: new FakeWindow() as unknown as Window,
      onDelivery: () => undefined,
      retryDelayMs: 5,
    })
    stream.start()
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    stream.reconnect()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    stream.dispose()
  })

  it('reports a shutdown bye to the page', async () => {
    const reasons: string[] = []
    const fetchImpl = vi.fn(
      async () =>
        new Response(streamOf(GREETING, 'event: bye\ndata: {"reason":"shutdown"}\n\n'), {
          status: 200,
          headers: SSE_HEADERS,
        }),
    )
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      document: new FakeDocument() as unknown as Document,
      window: new FakeWindow() as unknown as Window,
      onDelivery: () => undefined,
      onBye: (reason) => reasons.push(reason),
      retryDelayMs: 60_000,
    })
    stream.start()
    await vi.waitFor(() => {
      expect(reasons).toEqual(['shutdown'])
    })
    stream.dispose()
  })

  it('reconnects immediately when the browser comes back online', async () => {
    const document = new FakeDocument()
    const window = new FakeWindow()
    let calls = 0
    const fetchImpl = vi.fn(async () => {
      calls += 1
      if (calls === 1) return new Response(null, { status: 503 })
      return new Response(
        streamOf(
          'event: hello\ndata: {"pageId":"p_0123456789abcdef","serverTimeMs":1,"deliverySeq":0}\n\n',
        ),
        {
          status: 200,
          headers: SSE_HEADERS,
        },
      )
    })
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      document: document as unknown as Document,
      window: window as unknown as Window,
      onDelivery: () => undefined,
      retryDelayMs: 60_000,
    })
    stream.start()
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })
    window.emit('online')
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    })
    stream.dispose()
  })

  it('keeps retrying with the ladder well past the old nine-second window', async () => {
    vi.useFakeTimers()
    try {
      const fetchImpl = vi.fn(async () => new Response(null, { status: 503 }))
      const stream = createEventStream({
        pageId: 'p_0123456789abcdef',
        fetchImpl: fetchImpl as unknown as typeof fetch,
        document: new FakeDocument() as unknown as Document,
        window: new FakeWindow() as unknown as Window,
        onDelivery: () => undefined,
      })
      stream.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchImpl).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1_000)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(fetchImpl).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(fetchImpl).toHaveBeenCalledTimes(4)
      // 1s + 2s + 5s + 10s = 18s, beyond the old three-attempt ceiling.
      await vi.advanceTimersByTimeAsync(10_000)
      expect(fetchImpl).toHaveBeenCalledTimes(5)
      stream.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('rebuilds a fresh connection once on a host hint, not on ordinary focus changes', async () => {
    vi.useFakeTimers()
    const window = new FakeWindow()
    const document = new FakeDocument()
    const cancel = vi.fn()
    const fetchImpl = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'event: hello\ndata: {"pageId":"p_0123456789abcdef","serverTimeMs":1,"deliverySeq":0}\n\n',
            ),
          )
        },
        cancel,
      })
      return new Response(body, { headers: SSE_HEADERS })
    })
    const states: string[] = []
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      fetchImpl,
      document: document as unknown as Document,
      window: window as unknown as Window,
      onDelivery: () => undefined,
      onState: (state) => states.push(state),
    })
    try {
      stream.start()
      stream.reconnect()
      await vi.advanceTimersByTimeAsync(0)
      window.emit('online')
      document.emit('visibilitychange')
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      stream.reconnect()
      stream.reconnect()
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      expect(cancel).toHaveBeenCalledOnce()
      expect(states).toEqual(['open', 'closed', 'open'])
      expect(vi.getTimerCount()).toBe(1)
      stream.reconnect()
      stream.dispose()
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      stream.dispose()
      vi.useRealTimers()
    }
  })

  it('rebuilds the stream on the host request while it is still retrying', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 503 }))
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      document: new FakeDocument() as unknown as Document,
      window: new FakeWindow() as unknown as Window,
      onDelivery: () => undefined,
      retryDelaysMs: [5, 5, 5, 5, 5, 5],
    })
    stream.start()
    await vi.waitFor(() => {
      expect(fetchImpl.mock.calls.length).toBeGreaterThanOrEqual(6)
    })
    const before = fetchImpl.mock.calls.length
    stream.reconnect()
    await vi.waitFor(() => {
      expect(fetchImpl.mock.calls.length).toBeGreaterThan(before)
    })
    stream.dispose()
  })

  it('does not resurrect a stream replaced by another tab', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(streamOf(GREETING, 'event: bye\ndata: {"reason":"replaced"}\n\n'), {
          status: 200,
          headers: SSE_HEADERS,
        }),
    )
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      document: new FakeDocument() as unknown as Document,
      window: new FakeWindow() as unknown as Window,
      onDelivery: () => undefined,
      retryDelayMs: 5,
    })
    stream.start()
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    stream.reconnect()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    stream.dispose()
  })

  it('registers its transport listeners once across repeated starts', async () => {
    const document = new FakeDocument()
    const window = new FakeWindow()
    const fetchImpl = vi.fn(async () => new Response(null, { status: 503 }))
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      document: document as unknown as Document,
      window: window as unknown as Window,
      onDelivery: () => undefined,
      retryDelayMs: 60_000,
    })
    stream.start()
    stream.start()
    expect(window.count('online')).toBe(1)
    expect(window.count('pageshow')).toBe(1)
    expect(document.count('visibilitychange')).toBe(1)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    stream.dispose()
    expect(window.count('online')).toBe(0)
    expect(window.count('pageshow')).toBe(0)
    expect(document.count('visibilitychange')).toBe(0)
  })

  it('rebuilds after a frozen page resumes or returns from the back-forward cache', async () => {
    vi.useFakeTimers()
    const window = new EventTarget()
    const document = new FakeDocument()
    const fetchImpl = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(GREETING))
        },
      })
      return new Response(body, { headers: SSE_HEADERS })
    })
    const stream = createEventStream({
      pageId: 'p_0123456789abcdef',
      fetchImpl,
      document: document as unknown as Document,
      window: window as Window,
      onDelivery: vi.fn(),
    })
    try {
      stream.start()
      await vi.advanceTimersByTimeAsync(0)
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }))
      document.visibilityState = 'hidden'
      vi.setSystemTime(Date.now() + STREAM_IDLE_TIMEOUT_MS + 1)
      document.emit('visibilitychange')
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchImpl).toHaveBeenCalledOnce()
      document.visibilityState = 'visible'
      document.emit('visibilitychange')
      document.emit('visibilitychange')
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchImpl).toHaveBeenCalledTimes(3)
      expect(stream.connected).toBe(true)
    } finally {
      stream.dispose()
      vi.useRealTimers()
    }
  })

  it('treats a stream with no bytes for the idle window as half-open and reconnects', async () => {
    vi.useFakeTimers()
    try {
      const fetchImpl = vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode(GREETING))
              },
            }),
            { status: 200, headers: SSE_HEADERS },
          ),
      )
      const stream = createEventStream({
        pageId: 'p_0123456789abcdef',
        fetchImpl: fetchImpl as unknown as typeof fetch,
        document: new FakeDocument() as unknown as Document,
        window: new FakeWindow() as unknown as Window,
        onDelivery: () => undefined,
        retryDelayMs: 1_000,
      })
      stream.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS - 1)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1_001)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      stream.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('dispose aborts an idle connection and stops the stream', async () => {
    vi.useFakeTimers()
    try {
      let signal: AbortSignal | undefined
      const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal ?? undefined
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(': ping\n\n'))
            },
          }),
          { status: 200, headers: SSE_HEADERS },
        )
      })
      const stream = createEventStream({
        pageId: 'p_0123456789abcdef',
        fetchImpl: fetchImpl as unknown as typeof fetch,
        document: new FakeDocument() as unknown as Document,
        window: new FakeWindow() as unknown as Window,
        onDelivery: () => undefined,
        retryDelayMs: 5,
      })
      stream.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      stream.dispose()
      expect(signal?.aborted).toBe(true)
      await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS * 2 + 60_000)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('dispose cancels a pending retry', async () => {
    vi.useFakeTimers()
    try {
      const fetchImpl = vi.fn(async () => new Response(null, { status: 503 }))
      const stream = createEventStream({
        pageId: 'p_0123456789abcdef',
        fetchImpl: fetchImpl as unknown as typeof fetch,
        document: new FakeDocument() as unknown as Document,
        window: new FakeWindow() as unknown as Window,
        onDelivery: () => undefined,
        retryDelayMs: 1_000,
      })
      stream.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      stream.dispose()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
