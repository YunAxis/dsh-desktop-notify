// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * `GET /dnotify/click`: the HTTP fallback for an OS notification click.
 *
 * The OS opens this URL in a browser tab, so the tab exists before this handler
 * runs and no script can close it. With an attached page the click is also
 * delivered as a navigate command — the existing tab switches without losing
 * its state. The system-opened tab receives a regular DSH deep link; the
 * notification's capability must not also authenticate the tab.
 */

import type { ServerResponse } from 'node:http'
import { planActivation } from '../../domain/activation.ts'
import type { AckResult, Runtime } from '../../shared/contract.ts'
import { type ClickId, makeClickId } from '../../shared/ids.ts'
import type { WebRouteLike } from '../dsh.ts'
import type { DeepLink } from '../entry-url.ts'
import type { ClickRecord } from '../ledger.ts'
import type { PageRegistry } from '../page-registry.ts'
import type { RateLimiter } from '../rate-limit.ts'
import type { SseHub } from '../sse-channel.ts'
import type { TokenService } from '../token.ts'
import { readToken, rejectRateLimited, rejectToken, remoteKey } from './admission.ts'
import { sendEmpty, sendProblem } from './http.ts'

/** Dependencies of the click fallback. */
export interface ClickRouteDeps {
  readonly token: TokenService
  readonly registry: PageRegistry
  readonly hub: SseHub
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
    const raw = readToken(req)
    if (raw === null) {
      sendProblem(res, 'token-invalid', '缺少通知令牌。', '/dnotify/click')
      return
    }
    // Invalid tokens share the same admission budget and are verified at most once.
    const decision = deps.limiter.take(remoteKey(req), deps.now())
    if (!decision.allowed) {
      rejectRateLimited(res, decision, '/dnotify/click')
      return
    }
    // The token is single-use: reserve it before any side effect, and give the
    // reservation back only when this attempt reached nothing. A second click
    // of the same notification must not navigate twice.
    const claimed = deps.token.consume(raw)
    if (!claimed.ok) {
      rejectToken(res, claimed, '/dnotify/click')
      return
    }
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
    const record = (result: AckResult, pageId: string | null = null): void => {
      deps.recordClick?.({
        clickId,
        entry: 'http',
        result,
        targetKind: target.kind,
        pageId,
        atMs: deps.now(),
      })
    }
    const plan = planActivation(target, deps.registry.deliveryPages())
    if (plan.kind === 'ignore') {
      release()
      sendEmpty(res, 204)
      return
    }
    let link: string | null = null
    try {
      link = plan.kind === 'open-url' ? canonicalRedirect(plan.url) : deps.deepLink(target)
    } catch {
      // Treat an unresolvable origin as a failure before any side effects.
    }
    if (link === null) {
      release()
      record('open-failed')
      sendProblem(res, 'internal', '打开目标失败，详情见宿主日志。', '/dnotify/click')
      return
    }
    if (plan.kind === 'deliver') {
      const delivered = deps.hub.sendNavigate(plan.pageId, {
        clickId,
        target,
        deepLink: link,
        atMs: deps.now(),
      })
      // Even if the page vanished, the tab still navigates and the token stays spent.
      record(delivered ? 'navigated' : 'not-ready', plan.pageId)
    } else {
      record('navigated')
    }
    redirect(res, link)
  }
}
