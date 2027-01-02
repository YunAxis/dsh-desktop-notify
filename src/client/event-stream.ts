// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * `EventSource` cannot send the data-route guard header. This stream uses
 * fetch, with one retry timer and reconnect triggers from the browser.
 */

import {
  BIND_REPORTS_QUERY,
  CHATGPT_CHECK_ID_PATTERN,
  CHATGPT_CHECK_QUERY,
  type ChatGptCheck,
  CLIENT_HEADER,
  CLIENT_HEADER_VALUE,
  type Delivery,
  type HelloData,
  type JumpBrowser,
  NATIVE_JUMP_QUERY,
  type NativeJumpMessage,
  type NavigateCommand,
  PROBLEM_BASE,
  REPORT_AFTER_QUERY,
} from '../shared/contract.ts'
import { isClickId, isDeliveryId } from '../shared/ids.ts'
import {
  type ClickTarget,
  isBuiltinPage,
  isValidUrlTarget,
  SESSION_ID_PATTERN,
} from '../shared/target.ts'
import { createIdGuard } from './recent-ids.ts'
import { SAME_ORIGIN } from './request-policy.ts'
import { createSseParser, type SseMessage } from './sse-parser.ts'

export { createSseParser, type SseMessage } from './sse-parser.ts'

/** The host sends `hello` immediately; headers and comments alone cannot confirm a page. */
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

function parseHello(value: unknown, expectedPageId: string, expectedSeq: number): HelloData | null {
  if (!isRecord(value)) return null
  const { pageId, serverTimeMs, deliverySeq, streamSeq } = value
  if (
    pageId !== expectedPageId ||
    (streamSeq !== undefined && streamSeq !== expectedSeq) ||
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
    ...(streamSeq === undefined ? {} : { streamSeq }),
    serverTimeMs,
    deliverySeq,
    ...(value.startupMarket === true ? { startupMarket: true } : {}),
  }
}

/** Options for one page's stream. */
export interface EventStreamOptions {
  readonly nativeJump?:
    | {
        readonly browser: JumpBrowser
        receive(message: NativeJumpMessage, signal: AbortSignal): void
      }
    | undefined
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
  readonly onDenied?: () => void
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
  readonly claim: (id: string) => boolean
  readonly seq: number
  greeted: boolean
  rebuild: boolean
  deadlineMs: number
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
  run.deadlineMs = Date.now() + delay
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
  const parser = createSseParser(
    (message) => {
      if (ended || signal.aborted) return
      if (!run.greeted && message.event !== 'hello') return
      switch (message.event) {
        case 'hello': {
          if (run.greeted) return
          const hello = parseHello(eventPayload(message), options.pageId, run.seq)
          if (hello === null) return
          run.greeted = true
          options.onState?.('open')
          if (!signal.aborted) options.onHello?.(hello)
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
          if (delivery === null || !run.claim(delivery.deliveryId)) return
          onTraffic()
          options.onDelivery(delivery)
          return
        }
        case 'chatgpt-check': {
          if (options.onChatGptCheck === undefined) return
          const value = eventPayload(message)
          if (
            !isRecord(value) ||
            typeof value.checkId !== 'string' ||
            !CHATGPT_CHECK_ID_PATTERN.test(value.checkId) ||
            !run.claim(value.checkId)
          )
            return
          onTraffic()
          options.onChatGptCheck({ checkId: value.checkId }, signal)
          return
        }
        case 'native-jump': {
          const value = eventPayload(message)
          if (
            !options.nativeJump ||
            !isRecord(value) ||
            typeof value.marker !== 'string' ||
            !/^[0-9a-f]{32}$/.test(value.marker) ||
            typeof value.atMs !== 'number' ||
            !Number.isSafeInteger(value.atMs)
          )
            return
          const { marker, atMs, step } = value
          if (step === 'mark' || step === 'cancel') {
            if (step === 'mark' && !run.claim(`jump:${marker}`)) return
            options.nativeJump.receive({ marker, atMs, step }, signal)
          } else if (step === 'open') {
            const target = parseTarget(value.target)
            if (
              target?.kind === 'session' ||
              (target?.kind === 'page' && target.page !== 'settings-plugins')
            ) {
              options.nativeJump.receive({ marker, atMs, step, target }, signal)
            }
          }
          return
        }
        case 'navigate': {
          const command = parseNavigate(eventPayload(message))
          if (command === null || (!command.deliveryId && !run.claim(command.clickId))) return
          onTraffic()
          options.onNavigate?.(command)
          return
        }
      }
    },
    () => {
      if (!run.greeted || ended || signal.aborted) return
      onTraffic()
      options.onPing?.()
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
  let traffic = false
  const frames = connectionParser(run, options, () => {
    traffic = true
  })
  while (!run.controller.signal.aborted && !frames.ended) {
    const chunk = await reader.read()
    if (chunk.done || run.controller.signal.aborted) break
    if (chunk.value.length === 0) continue
    const greeted = run.greeted
    traffic = false
    frames.parser.push(chunk.value)
    if (frames.ended || run.controller.signal.aborted) break
    // Only a matching hello or a complete, accepted frame proves liveness.
    // Arm once per batch, even if the network split a frame into many reads.
    if (traffic) onTraffic()
    if (traffic || (!greeted && run.greeted)) resetTimeout(run, STREAM_IDLE_TIMEOUT_MS)
  }
}

function isEventResponse(response: Response): boolean {
  return (
    !response.redirected &&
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
  // Delivery, click and check ids have disjoint formats. Retain the guard
  // across reconnects, but never let a duplicate renew stream liveness.
  const claim = createIdGuard(128)
  let active: Connection | null = null
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let started = false
  let disposed = false
  let stopped = false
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
    connectSeq += 1
    const run: Connection = {
      claim,
      seq: connectSeq,
      greeted: false,
      rebuild: false,
      deadlineMs: 0,
      controller: new AbortController(),
      body: null,
      reader: null,
      timer: undefined,
    }
    active = run
    resetTimeout(run, STREAM_START_TIMEOUT_MS)
    try {
      const optIn = options.onChatGptCheck === undefined ? '' : `&${CHATGPT_CHECK_QUERY}=1`
      const reportAfter =
        options.getReportSeq === undefined
          ? ''
          : `&${REPORT_AFTER_QUERY}=${String(options.getReportSeq())}&${BIND_REPORTS_QUERY}=1`
      const jump = options.nativeJump ? `&${NATIVE_JUMP_QUERY}=${options.nativeJump.browser}` : ''
      const url = `${endpoint}?pageId=${encodeURIComponent(options.pageId)}&seq=${String(run.seq)}${optIn}${reportAfter}${jump}`
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { [CLIENT_HEADER]: CLIENT_HEADER_VALUE, accept: SSE_MEDIA_TYPE },
        ...SAME_ORIGIN,
        signal: run.controller.signal,
      })
      run.body = response.body
      if (run.controller.signal.aborted) return
      if (response.status === 401 || response.status === 403) {
        stopped = true
        options.onDenied?.()
        return
      }
      // A blocked socket cannot receive bye. A retry by its old page must
      // stop here, before increasing seq past the replacement's connection.
      if (
        response.status === 409 &&
        !response.redirected &&
        response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ===
          'application/problem+json'
      ) {
        const problem: unknown = await response.json()
        if (
          !run.controller.signal.aborted &&
          isRecord(problem) &&
          problem.type === `${PROBLEM_BASE}stream-replaced`
        )
          onBye('replaced')
        return
      }
      if (!isEventResponse(response) || run.body === null) return
      await readConnection(run, readOptions, onTraffic)
    } catch {
      // Timeouts, network failures and invalid framing all retry with backoff.
    } finally {
      stopConnection(run)
      run.reader?.releaseLock()
      active = null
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
  const reconnect = (): void => {
    if (active === null) {
      retryIfIdle()
      return
    }
    if (disposed || stopped || active.controller.signal.aborted) return
    // Leave an unexpired handshake in flight when two restore events coincide.
    if (!active.greeted && Date.now() < active.deadlineMs) return
    failures = 0
    active.rebuild = true
    stopConnection(active)
  }
  const onVisibility = (): void => {
    if (options.document.visibilityState !== 'visible') return
    // A suspended mobile browser can resume before its idle timeout runs.
    if (active === null || Date.now() >= active.deadlineMs) reconnect()
  }
  const onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) reconnect()
  }

  return {
    start() {
      if (disposed || started) return
      started = true
      options.window.addEventListener('online', retryIfIdle)
      options.window.addEventListener('pageshow', onPageShow)
      options.document.addEventListener('visibilitychange', onVisibility)
      void connect()
    },
    reconnect,
    dispose() {
      if (disposed) return
      disposed = true
      clearRetry()
      if (active !== null) stopConnection(active)
      if (started) {
        options.window.removeEventListener('online', retryIfIdle)
        options.window.removeEventListener('pageshow', onPageShow)
        options.document.removeEventListener('visibilitychange', onVisibility)
      }
    },
    get connected() {
      return active?.greeted === true && !active.controller.signal.aborted
    },
  }
}
