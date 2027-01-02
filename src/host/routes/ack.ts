// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * `POST /dnotify/ack`: the click result the browser line reports.
 *
 * The host's outstanding delivery records own receipt deduplication.
 * No browser field can override the original recipient or target kind.
 */

import { type DesktopAck, LIMITS } from '../../shared/contract.ts'
import type { LoggerLike, PeerScope, WebRouteLike } from '../dsh.ts'
import type { IssuedDeliveries } from '../issued-deliveries.ts'
import type { ClickRecord } from '../ledger.ts'
import type { RateLimiter } from '../rate-limit.ts'
import { parseAck, parseDesktopAck } from '../validation.ts'
import {
  isDirectHostRequest,
  isJsonContentType,
  parseJson,
  readBoundedBody,
  sendEmpty,
  sendProblem,
} from './http.ts'

/** Dependencies of the ack route. */
export interface AckDeps {
  readonly limiter: RateLimiter
  readonly now: () => number
  readonly logger: LoggerLike
  readonly onDesktopAck?: (ack: DesktopAck) => boolean
  readonly onAck: (row: ClickRecord) => void
  readonly issued: Pick<IssuedDeliveries, 'acknowledge'>
  readonly maxBodyBytes?: number
}

/** Build the acknowledgement handler. */
export function createAckHandler(deps: AckDeps): WebRouteLike['handler'] {
  const maxBytes = deps.maxBodyBytes ?? LIMITS.requestBodyBytes
  return async (req, res, peer?: PeerScope) => {
    if (!isJsonContentType(req)) {
      sendProblem(res, 'body-invalid', '请求体必须是 application/json。', '/dnotify/ack')
      return
    }
    const body = await readBoundedBody(req, maxBytes, peer?.signal)
    if (peer?.signal?.aborted === true) {
      sendProblem(res, 'forbidden', '当前所有者会话已失效。', '/dnotify/ack')
      return
    }
    if (!body.ok) {
      if (body.reason === 'too-large') {
        sendProblem(res, 'body-too-large', '请求体超过 4 KiB。', '/dnotify/ack')
      } else {
        sendProblem(res, 'body-invalid', '请求体无法读取。', '/dnotify/ack')
      }
      return
    }
    const json = parseJson(body.text)
    if (!json.ok) {
      sendProblem(res, 'body-invalid', '请求体不是合法 JSON。', '/dnotify/ack')
      return
    }
    const browser = parseAck(json.value)
    const parsed =
      !browser.ok && deps.onDesktopAck && isDirectHostRequest(req)
        ? parseDesktopAck(json.value)
        : browser
    if (!parsed.ok) {
      deps.logger.debug({ route: 'ack', reason: 'schema-invalid' }, 'ack.invalid')
      sendProblem(res, 'body-invalid', '请求体不符合 ack 契约。', '/dnotify/ack')
      return
    }

    const now = deps.now()
    const decision = deps.limiter.take(peer?.id ?? 'anonymous', now)
    if (!decision.allowed) {
      res.setHeader('retry-after', String(decision.retryAfterSec))
      sendProblem(res, 'rate-limited', '回报过于频繁。', '/dnotify/ack')
      return
    }
    if (parsed.value.entry === 'desktop') {
      deps.onDesktopAck?.(parsed.value)
      sendEmpty(res, 204)
      return
    }
    const row = deps.issued.acknowledge(parsed.value, now)
    if (row) deps.onAck(row)
    else deps.logger.debug({ route: 'ack', reason: 'unknown-or-duplicate' }, 'ack.ignored')
    sendEmpty(res, 204)
  }
}
