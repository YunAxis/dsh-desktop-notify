// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** `POST /dnotify/firefox-pref`: read, change, and optionally restart Firefox. */

import type { FirefoxPrefAction } from '../../shared/contract.ts'
import type { PeerScope, WebRouteLike } from '../dsh.ts'
import type { FirefoxPrefManager } from '../firefox-pref.ts'
import { restartFirefox } from '../firefox-restart.ts'
import type { RateLimiter } from '../rate-limit.ts'
import { remoteKey } from './admission.ts'
import {
  isDirectHostRequest,
  isJsonContentType,
  parseJson,
  readBoundedBody,
  sendJson,
  sendProblem,
} from './http.ts'

const ACTIONS: readonly FirefoxPrefAction[] = ['status', 'set', 'revert']

/** Body ceiling: action, restart flag, and a bounded reopen URL. */
const BODY_MAX_BYTES = 4096

/** Dependencies of the Firefox-preference route. */
export interface FirefoxPrefRouteDeps {
  readonly manager: FirefoxPrefManager
  readonly origin: () => string
  /** Optional shared limiter; absent in unit tests that call the handler alone. */
  readonly limiter?: RateLimiter
  readonly now?: () => number
}

function requestOf(value: unknown): {
  readonly action: FirefoxPrefAction
  readonly restart: boolean
  readonly reopenUrl: unknown
} | null {
  if (typeof value !== 'object' || value === null) return null
  const { action, restart, reopenUrl } = value as Record<string, unknown>
  if (typeof action !== 'string' || !(ACTIONS as readonly string[]).includes(action)) return null
  return { action: action as FirefoxPrefAction, restart: restart === true, reopenUrl }
}

/** Reopen only the configured DSH root, without browser state or URL credentials. */
function safeReopenUrl(value: unknown, hostOrigin: () => string): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return undefined
  try {
    const base = new URL(hostOrigin()).origin
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (url.origin !== base || url.pathname !== '/') return undefined
    if (url.username !== '' || url.password !== '') return undefined
    return `${base}/`
  } catch {
    return undefined
  }
}

/** Build the Firefox-preference handler. */
export function createFirefoxPrefHandler(deps: FirefoxPrefRouteDeps): WebRouteLike['handler'] {
  let busy = false
  return async (req, res, peer?: PeerScope) => {
    if (peer?.principal.kind !== 'owner') {
      sendProblem(res, 'forbidden', '仅本机所有者可修改 Firefox 配置。', '/dnotify/firefox-pref')
      return
    }
    const decision = deps.limiter?.take(peer.id ?? remoteKey(req), deps.now?.() ?? Date.now())
    if (decision !== undefined && !decision.allowed) {
      res.setHeader('retry-after', String(decision.retryAfterSec))
      sendProblem(res, 'rate-limited', 'Firefox 配置请求过于频繁。', '/dnotify/firefox-pref')
      return
    }
    if (!isJsonContentType(req)) {
      sendProblem(res, 'body-invalid', '请求体必须是 application/json。', '/dnotify/firefox-pref')
      return
    }
    const body = await readBoundedBody(req, BODY_MAX_BYTES, peer?.signal)
    if (peer.signal?.aborted === true) {
      sendProblem(res, 'forbidden', '当前所有者会话已失效。', '/dnotify/firefox-pref')
      return
    }
    if (!body.ok) {
      sendProblem(res, 'body-invalid', '请求体无法读取。', '/dnotify/firefox-pref')
      return
    }
    const json = parseJson(body.text)
    if (!json.ok) {
      sendProblem(res, 'body-invalid', '请求体不是合法 JSON。', '/dnotify/firefox-pref')
      return
    }
    const request = requestOf(json.value)
    if (request === null) {
      sendProblem(
        res,
        'body-invalid',
        'action 必须是 status、set 或 revert。',
        '/dnotify/firefox-pref',
      )
      return
    }

    const { action, restart, reopenUrl } = request
    const local = isDirectHostRequest(req)
    if (action === 'status' || !local) {
      const snapshot = deps.manager.status({ local })
      sendJson(
        res,
        200,
        action !== 'status' && restart ? { ...snapshot, restart: 'failed' } : snapshot,
      )
      return
    }

    if (busy) {
      sendProblem(res, 'server-busy', '已有 Firefox 配置操作正在进行。', '/dnotify/firefox-pref')
      return
    }
    busy = true
    try {
      const result = deps.manager.apply(action, { local })
      if (result.error !== undefined) {
        sendProblem(
          res,
          'internal',
          '无法安全读取或写入 Firefox user.js，未修改任何内容。',
          '/dnotify/firefox-pref',
        )
        return
      }
      if (!restart) {
        sendJson(res, 200, result.snapshot)
        return
      }
      if (result.profilePath === null) {
        sendJson(res, 200, {
          ...result.snapshot,
          restart: result.snapshot.reason === 'no-profile' ? 'no-profile' : 'failed',
        })
        return
      }
      const restarted = await restartFirefox(
        { path: result.profilePath },
        safeReopenUrl(reopenUrl, deps.origin),
      )
      sendJson(res, 200, {
        ...result.snapshot,
        restart: restarted.ok
          ? 'ok'
          : restarted.reason === 'unsupported'
            ? 'unsupported'
            : 'failed',
      })
    } finally {
      busy = false
    }
  }
}
