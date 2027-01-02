// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * `GET /dnotify/events`: the page's SSE stream.
 *
 * The handler admits the page into the registry, then hands the response to
 * the hub. Closing the socket detaches the stream; replacing it with a second
 * connection is the hub's job.
 */

import {
  BIND_REPORTS_QUERY,
  CHATGPT_CHECK_QUERY,
  NATIVE_JUMP_QUERY,
  REPORT_AFTER_QUERY,
} from '../../shared/contract.ts'
import type { WebRouteLike } from '../dsh.ts'
import { type PageRegistry, parsePageId } from '../page-registry.ts'
import type { SseHub } from '../sse-channel.ts'
import { isDirectHostRequest, requestUrl, sendProblem } from './http.ts'

const SEQ_PATTERN = /^(0|[1-9][0-9]{0,15})$/

/** Options of the events route. */
interface EventsRouteOptions {
  /** Called after a page's stream is attached, so the host can stop waiting. */
  readonly onAttached?: () => void
  /** Only request data while the host permits and needs this integration. */
  readonly wantsMarketReport?: () => boolean
}

/** Build the SSE handler. */
export function createEventsHandler(
  registry: PageRegistry,
  hub: SseHub,
  options: EventsRouteOptions = {},
): WebRouteLike['handler'] {
  return (req, res, peer) => {
    const url = requestUrl(req)
    const pageId = parsePageId(url.searchParams.get('pageId') ?? '')
    if (pageId === null) {
      sendProblem(res, 'body-invalid', 'pageId 缺失或格式不正确。', '/dnotify/events')
      return
    }
    const rawSeq = url.searchParams.get('seq')
    const seq = rawSeq === null ? undefined : Number(rawSeq)
    if (rawSeq !== null && (!SEQ_PATTERN.test(rawSeq) || !Number.isSafeInteger(seq))) {
      sendProblem(res, 'body-invalid', 'seq 必须是非负安全整数。', '/dnotify/events')
      return
    }
    const reportAfter = url.searchParams.get(REPORT_AFTER_QUERY)
    const floor = reportAfter === null ? undefined : Number(reportAfter)
    if (reportAfter !== null && (!SEQ_PATTERN.test(reportAfter) || !Number.isSafeInteger(floor))) {
      sendProblem(res, 'body-invalid', 'reportAfter 必须是非负安全整数。', '/dnotify/events')
      return
    }
    const bindReports = url.searchParams.get(BIND_REPORTS_QUERY) === '1'
    if (bindReports && seq === undefined) {
      sendProblem(res, 'body-invalid', '绑定页面上报需要提供 seq。', '/dnotify/events')
      return
    }
    const local = isDirectHostRequest(req)
    const stream = registry.prepareStream(pageId, local, {
      seq,
      reportAfter: floor,
      bindReports,
    })
    if (!stream.ok) {
      if (stream.reason === 'stale') {
        sendProblem(res, 'stream-replaced', '此页面已建立更新的通知连接。', '/dnotify/events')
        return
      }
      sendProblem(res, 'server-busy', '页面数量已达上限，请关闭闲置标签后重试。', '/dnotify/events')
      return
    }
    // The default browser Peer is shared; a derived signal avoids adding one
    // listener per tab directly to it. Revocation must stop existing streams too.
    const signal = peer?.signal === undefined ? undefined : AbortSignal.any([peer.signal])
    const browser = url.searchParams.get(NATIVE_JUMP_QUERY)
    const opened = hub.open(pageId, res, stream.detach, {
      ...(local &&
      peer?.principal.kind === 'owner' &&
      stream.boundSeq !== undefined &&
      floor !== undefined &&
      (browser === 'firefox' || browser === 'chrome')
        ? { jumpBrowser: browser }
        : {}),
      attach: stream.attach,
      streamSeq: stream.boundSeq,
      signal,
      startupMarket: options.wantsMarketReport?.() === true,
      ...(url.searchParams.get(CHATGPT_CHECK_QUERY) === '1' && peer?.principal.kind === 'owner'
        ? { chatGptPeerId: peer.id }
        : {}),
    })
    if (opened) options.onAttached?.()
  }
}
