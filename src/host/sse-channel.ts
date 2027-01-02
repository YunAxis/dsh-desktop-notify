// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * One SSE stream per page.
 *
 * A new stream for the same page replaces the old one. A writable response
 * receives `bye: replaced`; a blocked response is destroyed rather than
 * left waiting to write another frame. Backpressure has both a bounded queue
 * and a single drain deadline, so a stalled sink cannot pin a page slot.
 *
 * The 25-second comment is a transport keepalive, not a state poll: it writes
 * one SSE comment and reschedules itself, and it is cleared with the stream.
 */

import type { ServerResponse } from 'node:http'
import {
  type ChatGptCheck,
  type Delivery,
  type HelloData,
  type JumpBrowser,
  LIMITS,
  type NativeJumpMessage,
  type NavigateCommand,
} from '../shared/contract.ts'

/** Frame ceiling for one SSE event, from the protocol. */
const MAX_FRAME_BYTES = 32 * 1024
const DEFAULT_BLOCK_TIMEOUT_MS = 60_000

type EndReason = 'replaced' | 'shutdown'
type CloseReason = EndReason | 'transport-closed' | 'transport-failed'
type RefreshDelivery = () => Delivery | null

/** Revalidate only on drain. Issue acknowledgements only after the write. */
export interface DeliveryHooks {
  readonly refresh?: RefreshDelivery
  readonly onWritten?: () => void
}

interface Connection {
  readonly pageId: string
  readonly res: ServerResponse
  readonly onClose: (() => void) | undefined
  readonly unlisten: () => void
  readonly chatGptPeerId: string | undefined
  readonly jumpBrowser: JumpBrowser | undefined
  pingTimer: NodeJS.Timeout | undefined
  blockTimer: NodeJS.Timeout | undefined
  readonly queue: QueuedFrame[]
  closed: boolean
}

interface QueuedFrame {
  readonly pending: string | RefreshDelivery
  readonly onWritten: (() => void) | undefined
}

function responseEnded(res: ServerResponse): boolean {
  return res.destroyed || res.writableEnded
}

/** Options for a hub; all timings are injectable for tests. */
export interface SseHubOptions {
  readonly now?: () => number
  readonly pingMs?: number
  readonly queueDepth?: number
  readonly blockTimeoutMs?: number
}

interface OpenOptions {
  readonly jumpBrowser?: JumpBrowser
  readonly signal?: AbortSignal | undefined
  readonly streamSeq?: number | undefined
  /** Publish presence only once the response accepts its greeting. */
  readonly attach?: () => boolean
  readonly startupMarket?: boolean
  readonly chatGptPeerId?: string
}

/** Why one browser frame was or was not accepted. */
export type SseSendResult = 'sent' | 'missing' | 'too-large' | 'backpressure'

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function refreshedFrame(refresh: RefreshDelivery): string | null {
  try {
    const delivery = refresh()
    if (delivery === null) return null
    const body = frame('deliver', delivery)
    return Buffer.byteLength(body, 'utf8') <= MAX_FRAME_BYTES ? body : null
  } catch {
    // Losing access to the live settings invalidates only this delivery.
    return null
  }
}

/** The per-page stream registry. */
export class SseHub {
  private readonly connections = new Map<string, Connection>()
  private readonly now: () => number
  private readonly pingMs: number
  private readonly queueDepth: number
  private readonly blockTimeoutMs: number
  private droppedFrames = 0
  private deliveryCounter = 0

  constructor(options: SseHubOptions = {}) {
    this.now = options.now ?? Date.now
    this.pingMs = options.pingMs ?? LIMITS.ssePingMs
    this.queueDepth = options.queueDepth ?? LIMITS.sseQueueDepth
    this.blockTimeoutMs = options.blockTimeoutMs ?? DEFAULT_BLOCK_TIMEOUT_MS
  }

  /** Open (or replace) the stream for one page. */
  open(
    pageId: string,
    res: ServerResponse,
    onClose?: () => void,
    options: OpenOptions = {},
  ): boolean {
    const ended = (): void => this.finish(connection, 'transport-closed')
    const failed = (): void => this.finish(connection, 'transport-failed')
    const drained = (): void => {
      this.clearBlockTimer(connection)
      this.flush(connection)
    }
    const connection: Connection = {
      pageId,
      res,
      onClose,
      chatGptPeerId: options.chatGptPeerId,
      jumpBrowser: options.jumpBrowser,
      unlisten: () => {
        options.signal?.removeEventListener('abort', failed)
        res.off('close', ended)
        res.off('finish', ended)
        res.off('error', failed)
        res.off('drain', drained)
      },
      pingTimer: undefined,
      blockTimer: undefined,
      queue: [],
      closed: false,
    }
    if (responseEnded(res)) {
      ended()
      return false
    }
    if (options.signal?.aborted) {
      failed()
      return false
    }
    res.once('close', ended)
    res.once('finish', ended)
    res.on('error', failed)
    options.signal?.addEventListener('abort', failed, { once: true })
    try {
      res.statusCode = 200
      res.setHeader('content-type', 'text/event-stream; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.setHeader('connection', 'keep-alive')
      res.setHeader('x-accel-buffering', 'no')
      res.setHeader('x-content-type-options', 'nosniff')
      res.setHeader('referrer-policy', 'no-referrer')
      const hello: HelloData = {
        pageId,
        ...(options.streamSeq === undefined ? {} : { streamSeq: options.streamSeq }),
        serverTimeMs: this.now(),
        deliverySeq: this.deliveryCounter,
        ...(options.startupMarket === true ? { startupMarket: true } : {}),
      }
      if (!this.write(connection, frame('hello', hello))) return false
      if (responseEnded(res) || options.attach?.() === false) {
        failed()
        return false
      }
      res.on('drain', drained)
      this.schedulePing(connection)
    } catch {
      failed()
      return false
    }
    // Publish the new owner before cleanup can trigger any synchronous socket callbacks.
    const previous = this.connections.get(pageId)
    this.connections.set(pageId, connection)
    if (previous) this.finish(previous, 'replaced')
    return !connection.closed
  }

  /** Send one delivery; false means the page has no stream or the frame was dropped. */
  send(pageId: string, delivery: Delivery): boolean {
    return this.sendDelivery(pageId, delivery) === 'sent'
  }

  /** A queued delivery must still be permitted when the stream drains. */
  sendDelivery(pageId: string, delivery: Delivery, hooks?: DeliveryHooks): SseSendResult {
    return this.sendFrame(pageId, 'deliver', delivery, hooks)
  }

  /** Ask an open page to select a target without showing a notification. */
  sendNavigate(pageId: string, command: NavigateCommand): boolean {
    return this.sendFrame(pageId, 'navigate', command) === 'sent'
  }

  /** Bind both phases to this particular authenticated transport, never its replacement. */
  jumpChannel(pageId: string) {
    const connection = this.connections.get(pageId)
    if (!connection?.jumpBrowser) return null
    const current = () =>
      !connection.closed &&
      this.connections.get(pageId) === connection &&
      !responseEnded(connection.res)
    return {
      browser: connection.jumpBrowser,
      current,
      send: (message: NativeJumpMessage) =>
        current() && this.sendFrame(pageId, 'native-jump', message) === 'sent',
    }
  }

  /** Request verification from just one capable, authenticated connection. */
  requestChatGptCheck(check: ChatGptCheck) {
    for (const connection of this.connections.values()) {
      const { pageId, chatGptPeerId: peerId } = connection
      if (peerId === undefined || this.sendFrame(pageId, 'chatgpt-check', check) !== 'sent')
        continue
      return {
        pageId,
        peerId,
        isCurrent: () =>
          !connection.closed &&
          !responseEnded(connection.res) &&
          this.connections.get(pageId) === connection,
      }
    }
    return null
  }

  private sendFrame(
    pageId: string,
    event: 'deliver' | 'navigate' | 'chatgpt-check' | 'native-jump',
    data: unknown,
    hooks?: DeliveryHooks,
  ): SseSendResult {
    const connection = this.connections.get(pageId)
    if (connection === undefined || connection.closed) return 'missing'
    // Navigation authority and short-lived challenges cannot wait behind notifications.
    if (event !== 'deliver' && connection.blockTimer !== undefined) return 'backpressure'
    const body = frame(event, data)
    if (Buffer.byteLength(body, 'utf8') > MAX_FRAME_BYTES) return 'too-large'
    const accepted = this.write(connection, body, hooks?.onWritten, hooks?.refresh)
    if (accepted && event === 'deliver') this.deliveryCounter += 1
    if (accepted) return 'sent'
    // `write` closes the connection only when the socket itself failed; an
    // open connection that refused the frame is a bounded-queue overflow.
    return connection.closed ? 'missing' : 'backpressure'
  }

  /** End one stream with a reason. */
  close(pageId: string, reason: EndReason): void {
    const connection = this.connections.get(pageId)
    if (connection !== undefined) this.finish(connection, reason)
  }

  /** End every stream, for plugin disposal. */
  closeAll(reason: EndReason): void {
    for (const pageId of [...this.connections.keys()]) this.close(pageId, reason)
  }

  /** Number of open streams. */
  get size(): number {
    return this.connections.size
  }

  /** Frames refused or left unsent in a blocked stream's queue. */
  get dropped(): number {
    return this.droppedFrames
  }

  /** Number of deliveries accepted for immediate or queued transmission. */
  get deliverySeq(): number {
    return this.deliveryCounter
  }

  private write(
    connection: Connection,
    body: string,
    onWritten?: () => void,
    refresh?: RefreshDelivery,
  ): boolean {
    if (connection.closed) return false
    if (responseEnded(connection.res)) {
      this.finish(connection, 'transport-closed')
      return false
    }
    if (connection.blockTimer !== undefined) {
      return this.enqueue(connection, { pending: refresh ?? body, onWritten })
    }
    try {
      const ready = connection.res.write(body)
      if (connection.closed) return false
      // The response accepted this frame. A queued frame only reaches this
      // point when a drain flushes it, and a dropped queue entry never does.
      if (onWritten !== undefined) {
        try {
          onWritten()
        } catch {
          // A diagnostic callback must not turn an accepted write into a failure.
        }
      }
      if (!ready) this.startBlockTimer(connection)
      return true
    } catch {
      this.finish(connection, 'transport-failed')
      return false
    }
  }

  private enqueue(connection: Connection, queued: QueuedFrame): boolean {
    if (connection.queue.length >= this.queueDepth) {
      this.droppedFrames += 1
      return false
    }
    connection.queue.push(queued)
    return true
  }

  private flush(connection: Connection): void {
    while (!connection.closed && connection.blockTimer === undefined) {
      const queued = connection.queue.shift()
      if (queued === undefined) return
      const { pending, onWritten } = queued
      const body = typeof pending === 'string' ? pending : refreshedFrame(pending)
      if (body === null) {
        this.droppedFrames += 1
        continue
      }
      if (!this.write(connection, body, onWritten)) {
        // finish() accounts for the remaining queue, excluding this shifted entry.
        this.droppedFrames += 1
        return
      }
    }
  }

  private startBlockTimer(connection: Connection): void {
    connection.blockTimer = setTimeout(() => {
      this.finish(connection, 'transport-failed')
    }, this.blockTimeoutMs)
    connection.blockTimer.unref?.()
  }

  private clearBlockTimer(connection: Connection): void {
    if (connection.blockTimer === undefined) return
    clearTimeout(connection.blockTimer)
    connection.blockTimer = undefined
  }

  private schedulePing(connection: Connection): void {
    connection.pingTimer = setTimeout(() => {
      connection.pingTimer = undefined
      if (connection.closed) return
      // A keepalive comment never enters the delivery queue.
      if (connection.blockTimer === undefined) this.write(connection, ': ping\n\n')
      if (!connection.closed) this.schedulePing(connection)
    }, this.pingMs)
    connection.pingTimer.unref?.()
  }

  /** Drop the slot before touching the transport, which may close asynchronously. */
  private finish(connection: Connection, reason: CloseReason): void {
    if (connection.closed) return
    connection.closed = true
    const { pageId, res } = connection
    if (this.connections.get(pageId) === connection) this.connections.delete(pageId)
    const blocked = connection.blockTimer !== undefined
    this.clearBlockTimer(connection)
    if (connection.pingTimer !== undefined) clearTimeout(connection.pingTimer)
    connection.pingTimer = undefined
    this.droppedFrames += connection.queue.length
    connection.queue.length = 0
    connection.unlisten()
    try {
      if (reason === 'transport-closed' || responseEnded(res)) return
      if (!blocked && (reason === 'replaced' || reason === 'shutdown')) {
        try {
          if (res.write(frame('bye', { reason }))) {
            res.end()
            return
          }
        } catch {
          // A failed final write cannot be drained gracefully.
        }
      }
      res.destroy()
    } finally {
      connection.onClose?.()
    }
  }
}
