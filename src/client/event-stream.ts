// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * `EventSource` cannot send the data-route guard header. This stream uses
 * fetch, with one retry timer and reconnect triggers from the browser.
 */

import {
  CHATGPT_CHECK_ID_PATTERN,
  CHATGPT_CHECK_QUERY,
  type ChatGptCheck,
  CLIENT_HEADER,
  CLIENT_HEADER_VALUE,
  type Delivery,
  type HelloData,
  type NavigateCommand,
  REPORT_AFTER_QUERY,
} from '../shared/contract.ts'
import { isClickId, isDeliveryId } from '../shared/ids.ts'
import {
  type ClickTarget,
  isBuiltinPage,
  isValidUrlTarget,
  SESSION_ID_PATTERN,
} from '../shared/target.ts'
import { createSseParser, type SseMessage } from './sse-parser.ts'

export { createSseParser, type SseMessage } from './sse-parser.ts'

/** The host sends `hello` immediately; cover both response headers and first bytes. */
export const STREAM_START_TIMEOUT_MS = 1_500
/** The host's keepalive is every 25 seconds; a socket may go silent after sleep. */
export const STREAM_IDLE_TIMEOUT_MS = 60_000
const SSE_MEDIA_TYPE = 'text/event-stream'
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 30_000, 60_000] as const

type InternalTarget = Extract<ClickTarget, { kind: 'session' | 'page' }>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function parseTarget(value: unknown): ClickTarget | null {
  if (!isRecord(value)) return null
  switch (value.kind) {
    case 'none':
      return { kind: 'none' }
    case 'session':
      return typeof value.sessionId === 'string' && SESSION_ID_PATTERN.test(value.sessionId)
        ? { kind: 'session', sessionId: value.sessionId }
        : null
    case 'page':
      return isBuiltinPage(value.page) ? { kind: 'page', page: value.page } : null
    case 'url':
      return typeof value.url === 'string' && isValidUrlTarget(value.url)
        ? { kind: 'url', url: value.url }
        : null
    default:
      return null
  }
}

/** Narrow a wire delivery before it reaches the presentation layer. */
export function parseDelivery(value: unknown): Delivery | null {
  if (!isRecord(value)) return null
  if (
    typeof value.deliveryId !== 'string' ||
    !isDeliveryId(value.deliveryId) ||
    value.tag !== `ddn:${value.deliveryId}` ||
    typeof value.title !== 'string' ||
    typeof value.body !== 'string' ||
    typeof value.deepLink !== 'string' ||
    typeof value.createdAtMs !== 'number' ||
    !Number.isFinite(value.createdAtMs)
  ) {
    return null
  }
  const target = parseTarget(value.target)
  if (target === null) return null
  return {
    deliveryId: value.deliveryId,
    title: value.title,
    body: value.body,
    tag: value.tag,
    deepLink: value.deepLink,
    createdAtMs: value.createdAtMs,
    target,
  }
}

/** Only session and built-in page targets travel over the navigation command. */
export function parseNavigate(
  value: unknown,
): (NavigateCommand & { target: InternalTarget }) | null {
  if (!isRecord(value)) return null
  if (
    typeof value.clickId !== 'string' ||
    !isClickId(value.clickId) ||
    typeof value.deepLink !== 'string' ||
    typeof value.atMs !== 'number' ||
    !Number.isFinite(value.atMs)
  ) {
    return null
  }
  const target = parseTarget(value.target)
  if (target?.kind !== 'session' && target?.kind !== 'page') return null
  const command = { clickId: value.clickId, target, deepLink: value.deepLink, atMs: value.atMs }
  if (value.deliveryId === undefined) return command
  if (typeof value.deliveryId !== 'string' || !isDeliveryId(value.deliveryId)) return null
  return { ...command, deliveryId: value.deliveryId }
}

function parseHello(value: unknown, expectedPageId: string): HelloData | null {
  if (!isRecord(value)) return null
  const { pageId, serverTimeMs, deliverySeq } = value
  if (
    pageId !== expectedPageId ||
    typeof serverTimeMs !== 'number' ||
    !Number.isFinite(serverTimeMs)
  ) {
    return null
  }
  if (typeof deliverySeq !== 'number' || !Number.isSafeInteger(deliverySeq) || deliverySeq < 0) {
    return null
  }
  return {
    pageId,
    serverTimeMs,
    deliverySeq,
    ...(value.startupMarket === true ? { startupMarket: true } : {}),
  }
}

/** Options for one page's stream. */
export interface EventStreamOptions {
  readonly pageId: string
  /** Highest report sequence already sent when a new stream is requested. */
  readonly getReportSeq?: () => number
  readonly endpoint?: string
  readonly fetchImpl?: typeof fetch
  readonly document: Document
  readonly window: Window
  readonly onDelivery: (delivery: Delivery) => void
  readonly onNavigate?: (command: NavigateCommand) => void
  readonly onChatGptCheck?: (check: ChatGptCheck, signal: AbortSignal) => void
  readonly onHello?: (hello: HelloData) => void
  readonly onBye?: (reason: 'replaced' | 'shutdown') => void
  /** `closed` also reports an initial failed connection attempt. */
  readonly onState?: (state: 'open' | 'closed') => void
  readonly onPing?: () => void
  readonly retryDelayMs?: number
  readonly retryDelaysMs?: readonly number[]
}

export interface EventStream {
  start(): void
  reconnect(): void
  dispose(): void
  readonly connected: boolean
}

interface Connection {
  greeted: boolean
  rebuild: boolean
  readonly controller: AbortController
  body: ReadableStream<Uint8Array> | null
  reader: ReadableStreamDefaultReader<Uint8Array> | null
  timer: ReturnType<typeof setTimeout> | undefined
}

function stopConnection(run: Connection): void {
  if (run.timer !== undefined) clearTimeout(run.timer)
  run.timer = undefined
  run.controller.abort()
  // The explicit cancel also unblocks reader.read if the body is not backed
  // by native fetch. Do not await cancellation before releasing resources.
  const stream = run.reader ?? run.body
  void stream?.cancel().catch(() => undefined)
}

function resetTimeout(run: Connection, delay: number): void {
  if (run.timer !== undefined) clearTimeout(run.timer)
  run.timer = setTimeout(() => stopConnection(run), delay)
}

function eventPayload(message: SseMessage): unknown {
  try {
    return JSON.parse(message.data) as unknown
  } catch {
    return null
  }
}

function connectionParser(run: Connection, options: EventStreamOptions, onTraffic: () => void) {
  const signal = run.controller.signal
  let ended = false
  let lastChatGptCheck: string | undefined
  const parser = createSseParser(
    (message) => {
      if (ended || signal.aborted) return
      switch (message.event) {
        case 'hello': {
          if (run.greeted) return
          const hello = parseHello(eventPayload(message), options.pageId)
          if (hello === null) return
          run.greeted = true
          options.onHello?.(hello)
          return
        }
        case 'bye': {
          const value = eventPayload(message)
          if (!isRecord(value) || (value.reason !== 'replaced' && value.reason !== 'shutdown'))
            return
          ended = true
          options.onBye?.(value.reason)
          return
        }
        case 'deliver': {
          const delivery = parseDelivery(eventPayload(message))
          if (delivery === null) return
          onTraffic()
          options.onDelivery(delivery)
          return
        }
        case 'chatgpt-check': {
          if (!run.greeted || options.onChatGptCheck === undefined) return
          const value = eventPayload(message)
          if (
            !isRecord(value) ||
            typeof value.checkId !== 'string' ||
            !CHATGPT_CHECK_ID_PATTERN.test(value.checkId) ||
            lastChatGptCheck === value.checkId
          )
            return
          lastChatGptCheck = value.checkId
          options.onChatGptCheck({ checkId: value.checkId }, signal)
          return
        }
        case 'navigate': {
          const command = parseNavigate(eventPayload(message))
          if (command === null) return
          onTraffic()
          options.onNavigate?.(command)
          return
        }
      }
    },
    () => {
      if (!ended && !signal.aborted) options.onPing?.()
    },
  )
  return {
    parser,
    get ended() {
      return ended
    },
  }
}

async function readConnection(run: Connection, options: EventStreamOptions, onTraffic: () => void) {
  if (run.body === null) return
  const reader = run.body.getReader()
  run.reader = reader
  const frames = connectionParser(run, options, onTraffic)
  while (!run.controller.signal.aborted && !frames.ended) {
    const chunk = await reader.read()
    if (chunk.done || run.controller.signal.aborted) break
    if (chunk.value.length === 0) continue
    resetTimeout(run, STREAM_IDLE_TIMEOUT_MS)
    frames.parser.push(chunk.value)
  }
}

function isEventResponse(response: Response): boolean {
  return (
    response.status === 200 &&
    response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() === SSE_MEDIA_TYPE
  )
}

/** Create (but do not start) the stream. */
export function createEventStream(options: EventStreamOptions): EventStream {
  const endpoint = options.endpoint ?? '/dnotify/events'
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
  const retryDelayMs = options.retryDelayMs ?? 1_000
  const retryLadder = options.retryDelaysMs ?? [retryDelayMs, ...RETRY_DELAYS_MS]
  let active: Connection | null = null
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let started = false
  let disposed = false
  let stopped = false
  let open = false
  let connectSeq = 0
  let failures = 0

  const clearRetry = (): void => {
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    retryTimer = undefined
  }

  const scheduleRetry = (): void => {
    if (disposed || stopped || retryTimer !== undefined) return
    const delay = retryLadder[Math.min(failures, retryLadder.length - 1)] ?? retryDelayMs
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      void connect()
    }, delay)
    failures += 1
  }

  const onTraffic = (): void => {
    // A bare hello is not a useful connection if the host then closes it.
    failures = 0
  }
  const onBye = (reason: 'replaced' | 'shutdown'): void => {
    stopped = reason === 'replaced'
    if (!stopped) failures = 0
    options.onBye?.(reason)
  }
  const readOptions = { ...options, onBye }

  const connect = async (): Promise<void> => {
    if (disposed || stopped || active !== null) return
    clearRetry()
    const run: Connection = {
      greeted: false,
      rebuild: false,
      controller: new AbortController(),
      body: null,
      reader: null,
      timer: undefined,
    }
    active = run
    connectSeq += 1
    resetTimeout(run, STREAM_START_TIMEOUT_MS)
    try {
      const optIn = options.onChatGptCheck === undefined ? '' : `&${CHATGPT_CHECK_QUERY}=1`
      const reportAfter =
        options.getReportSeq === undefined
          ? ''
          : `&${REPORT_AFTER_QUERY}=${String(options.getReportSeq())}`
      const url = `${endpoint}?pageId=${encodeURIComponent(options.pageId)}&seq=${String(connectSeq)}${optIn}${reportAfter}`
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { [CLIENT_HEADER]: CLIENT_HEADER_VALUE, accept: SSE_MEDIA_TYPE },
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: run.controller.signal,
      })
      run.body = response.body
      if (run.controller.signal.aborted) return
      if (response.status === 401 || response.status === 403) stopped = true
      if (!isEventResponse(response) || run.body === null) return
      open = true
      options.onState?.('open')
      await readConnection(run, readOptions, onTraffic)
    } catch {
      // Timeouts, network failures and invalid framing all retry with backoff.
    } finally {
      stopConnection(run)
      run.reader?.releaseLock()
      active = null
      open = false
      if (!disposed) options.onState?.('closed')
      if (run.rebuild) void connect()
      else scheduleRetry()
    }
  }

  const retryIfIdle = (): void => {
    if (disposed || stopped || active !== null) return
    failures = 0
    void connect()
  }
  const onVisibility = (): void => {
    if (options.document.visibilityState === 'visible') retryIfIdle()
  }

  return {
    start() {
      if (disposed || started) return
      started = true
      options.window.addEventListener('online', retryIfIdle)
      options.document.addEventListener('visibilitychange', onVisibility)
      void connect()
    },
    reconnect() {
      // A current report can prove the host lost a stream that still looks
      // open here. A new handshake may already be in flight; leave it alone.
      if (!active?.greeted) return retryIfIdle()
      if (disposed || stopped || active.controller.signal.aborted) return
      failures = 0
      active.rebuild = true
      stopConnection(active)
    },
    dispose() {
      if (disposed) return
      disposed = true
      clearRetry()
      if (active !== null) stopConnection(active)
      if (started) {
        options.window.removeEventListener('online', retryIfIdle)
        options.document.removeEventListener('visibilitychange', onVisibility)
      }
    },
    get connected() {
      return open
    },
  }
}
