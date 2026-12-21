// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * `POST /dnotify/activate`: the protocol forwarder entrance.
 *
 * The forwarder only posts; the host decides whether to deliver to an open
 * page or to launch a regular DSH deep link. On the desktop runtime the
 * shell window is raised first and the target is delivered over SSE, because
 * `dsh://open` carries no session parameter.
 */

import type { AckResult, Runtime } from '../../shared/contract.ts'
import type { Activator } from '../activator.ts'
import type { WebRouteLike } from '../dsh.ts'
import type { ClickRecord } from '../ledger.ts'
import type { RateLimiter } from '../rate-limit.ts'
import type { TokenService } from '../token.ts'
import { readToken, rejectRateLimited, rejectToken, remoteKey } from './admission.ts'
import { sendJson, sendProblem } from './http.ts'

/** Dependencies of the activate route. */
export interface ActivateRouteDeps {
  readonly token: TokenService
  readonly activator: Activator
  readonly limiter: RateLimiter
  readonly runtime: () => Runtime
  readonly now: () => number
  /** Diagnostic sink for a click this entrance handled. */
  readonly recordClick?: (row: ClickRecord) => void
}

/** Build the activate handler. */
export function createActivateHandler(deps: ActivateRouteDeps): WebRouteLike['handler'] {
  return async (req, res) => {
    // The forwarder sends no meaningful body; drain it so the socket can be
    // reused instead of waiting for the client to finish writing.
    req.resume()
    const raw = readToken(req)
    if (raw === null) {
      sendProblem(res, 'token-invalid', '缺少通知令牌。', '/dnotify/activate')
      return
    }
    // Verify without consuming first. Malformed, expired or foreign tokens
    // share the address bucket; a well-formed token is governed by its own
    // per-jti budget. That budget is checked before the first persistent write
    // so a rate-limited attempt leaves no consumed or released journal entry.
    const verified = deps.token.verify(raw)
    if (!verified.ok) {
      const decision = deps.limiter.take(remoteKey(req), deps.now())
      if (!decision.allowed) {
        rejectRateLimited(res, decision, '/dnotify/activate')
        return
      }
      rejectToken(res, verified, '/dnotify/activate')
      return
    }
    // A no-effect attempt returns the reservation, so the same capability can
    // be presented again. Cap that retry loop per token without sharing the
    // address bucket that failed attempts use.
    const tokenBudget = deps.limiter.take(`token:${verified.claims.jti}`, deps.now())
    if (!tokenBudget.allowed) {
      rejectRateLimited(res, tokenBudget, '/dnotify/activate')
      return
    }
    // Verification and reservation happen atomically here; a lost race or a
    // full journal is rejected without writing anything back.
    const claimed = deps.token.consume(raw)
    if (!claimed.ok) {
      rejectToken(res, claimed, '/dnotify/activate')
      return
    }
    // Single-use: reserve the token before the forwarder can cause a launch or
    // a delivery, and return the reservation when nothing was reached.
    const release = (): void => {
      deps.token.release(claimed.claims.jti)
    }

    let outcome: Awaited<ReturnType<Activator['activate']>>
    try {
      outcome = await deps.activator.activate(claimed.target, 'protocol')
    } catch {
      // The activator did not report whether anything was reached. Treat the
      // token as spent: replaying it could open the target a second time.
      sendProblem(res, 'internal', '打开目标失败，详情见宿主日志。', '/dnotify/activate')
      return
    }
    const record = (result: AckResult, pageId: string | null = null): void => {
      deps.recordClick?.({
        clickId: outcome.clickId,
        entry: 'protocol',
        result,
        targetKind: claimed.target.kind,
        pageId,
        atMs: deps.now(),
      })
    }
    switch (outcome.kind) {
      case 'ignored':
        release()
        record('no-window')
        sendJson(res, 200, { plan: 'ignored' })
        return
      case 'delivered':
        record('navigated', outcome.pageId)
        sendJson(res, 200, {
          plan: outcome.focused ? 'focused' : 'delivered',
          delivered: true,
          pageId: outcome.pageId,
        })
        return
      case 'focused':
        // The desktop window was raised; no target session was selected.
        record('focused')
        sendJson(res, 200, { plan: 'focused', delivered: false })
        return
      case 'opened':
        record('navigated')
        sendJson(res, 200, { plan: 'opened' })
        return
      case 'failed':
        // A retryable failure must not have produced a user-visible effect.
        // Once a desktop window was raised, keep the token spent even if the
        // page delivery that followed could not complete.
        if (!outcome.effective) release()
        record(outcome.reason === 'not-ready' ? 'not-ready' : 'open-failed')
        if (outcome.reason === 'not-ready') {
          sendProblem(
            res,
            'server-busy',
            outcome.effective
              ? '桌面窗口的唤起结果未确认，页面投递也未完成；本次点击不会重复执行，请直接在 DSH 中打开目标。'
              : '页面连接刚刚断开，请再点一次通知。',
            '/dnotify/activate',
          )
        } else {
          sendProblem(res, 'internal', '打开目标失败，详情见宿主日志。', '/dnotify/activate')
        }
    }
  }
}
