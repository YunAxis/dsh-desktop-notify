// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * `GET /dnotify/click`: the HTTP fallback for an OS notification click.
 *
 * The OS opened this tab already. Route the tab to its target without sending
 * a second navigation to an unrelated browser or device. The click capability
 * does not authenticate the tab.
 */

import type { ServerResponse } from 'node:http'
import type { AckResult, Runtime } from '../../shared/contract.ts'
import { type ClickId, makeClickId } from '../../shared/ids.ts'
import type { WebRouteLike } from '../dsh.ts'
import type { DeepLink } from '../entry-url.ts'
import type { ClickRecord } from '../ledger.ts'
import type { RateLimiter } from '../rate-limit.ts'
import type { TokenService } from '../token.ts'
import { claimClick, readToken } from './admission.ts'
import { headerValue, isDirectHostRequest, isSameOrigin, sendEmpty, sendProblem } from './http.ts'

/** Dependencies of the click fallback. */
export interface ClickRouteDeps {
  readonly token: TokenService
  readonly blocked?: () => boolean
  readonly deepLink: DeepLink
  readonly limiter: RateLimiter
  readonly runtime: () => Runtime
  readonly now: () => number
  readonly makeClickId?: () => ClickId
  /** Diagnostic sink for a click this entrance handled. */
  readonly recordClick?: (row: ClickRecord) => void
}

function redirect(res: ServerResponse, location: string): void {
  res.statusCode = 302
  res.setHeader('location', location)
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('referrer-policy', 'no-referrer')
  res.end()
}

/**
 * Normalize a redirect target before it reaches a header or a ledger row.
 *
 * `new URL` is what percent-encodes non-Latin-1 paths; a raw URL target such
 * as `https://example.com/你好` is valid for a click target but would make
 * `res.setHeader('location', ...)` throw. Keeping this at the route boundary
 * ensures a click is recorded as navigated only after its destination is
 * representable.
 */
function canonicalRedirect(value: string): string | null {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

/** Build the click fallback handler. */
export function createClickHandler(deps: ClickRouteDeps): WebRouteLike['handler'] {
  const makeId = deps.makeClickId ?? (() => makeClickId())

  return (req, res) => {
    // Only an OS-opened top-level document may redeem the link. Some browsers
    // omit Fetch Metadata for external navigation, so accept absent hints.
    const mode = headerValue(req, 'sec-fetch-mode')
    const dest = headerValue(req, 'sec-fetch-dest')
    if (
      deps.blocked?.() ||
      !isDirectHostRequest(req) ||
      !isSameOrigin(req) ||
      (mode !== undefined && mode !== 'navigate') ||
      (dest !== undefined && dest !== 'document') ||
      [headerValue(req, 'sec-purpose'), headerValue(req, 'purpose')].some(
        (value) => value && /prefetch|prerender/i.test(value),
      )
    ) {
      sendProblem(res, 'forbidden', '仅允许在本机打开可用的原生通知。', '/dnotify/click')
      return
    }
    const raw = readToken(req)
    if (raw === null) {
      sendProblem(res, 'token-invalid', '缺少通知令牌。', '/dnotify/click')
      return
    }
    const claimed = claimClick(req, res, deps, '/dnotify/click', raw, 'windows-web')
    if (!claimed) return
    // The token is single-use: reserve it before any side effect, and give the
    // reservation back only when this attempt reached nothing. A second click
    // of the same notification must not navigate twice.
    const jti = claimed.claims.jti
    const release = (): void => {
      deps.token.release(jti)
    }
    if (deps.runtime() === 'desktop') {
      release()
      sendProblem(
        res,
        'desktop-unsupported',
        '桌面端请使用通知自带的协议入口，HTTP 兜底不可鉴权。',
        '/dnotify/click',
      )
      return
    }

    const target = claimed.target
    const clickId = makeId()
    const record = (result: AckResult): void => {
      deps.recordClick?.({
        clickId,
        entry: 'http',
        result,
        targetKind: target.kind,
        pageId: null,
        atMs: deps.now(),
      })
    }
    if (target.kind === 'none') {
      release()
      sendEmpty(res, 204)
      return
    }
    let link: string | null = null
    try {
      link = canonicalRedirect(target.kind === 'url' ? target.url : deps.deepLink(target))
    } catch {
      // Treat an unresolvable origin as a failure before any side effects.
    }
    if (link === null) {
      release()
      record('open-failed')
      sendProblem(res, 'internal', '打开目标失败，详情见宿主日志。', '/dnotify/click')
      return
    }
    record('navigated')
    redirect(res, link)
  }
}
