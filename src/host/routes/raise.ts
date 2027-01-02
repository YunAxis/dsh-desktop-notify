// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * `POST /dnotify/raise`: show the DSH Desktop window after a page-level click.
 *
 * Electron hides the window instead of destroying it when the user closes it,
 * and a renderer's `window.focus()` cannot show a hidden window. The click
 * still selects the session, but the user sees nothing. The page therefore
 * asks the host to restore the Electron main window by handle.
 *
 * The route is owner-authenticated, same-origin, and client-header gated; it
 * accepts no payload and shows the Electron main window by handle on
 * Windows (or through the shell entrance elsewhere). A web host is a no-op.
 */

import type { Runtime } from '../../shared/contract.ts'
import type { PeerScope, WebRouteLike } from '../dsh.ts'
import type { RateLimiter } from '../rate-limit.ts'
import { remoteKey } from './admission.ts'
import { isDirectHostRequest, sendEmpty, sendJson, sendProblem } from './http.ts'

/** Dependencies of the raise route. */
export interface RaiseRouteDeps {
  readonly raiseWindow: (
    eligible: () => boolean,
  ) => Promise<{ readonly ok: boolean; readonly reason?: string }>
  readonly runtime: () => Runtime
  readonly enabled?: () => boolean
  readonly limiter: RateLimiter
  readonly now: () => number
}

/** Build the desktop window raise handler. */
export function createRaiseHandler(deps: RaiseRouteDeps): WebRouteLike['handler'] {
  return async (req, res, peer?: PeerScope) => {
    // The page sends no body; drain it so the socket can be reused.
    req.resume()
    if (peer?.principal.kind !== 'owner' || peer.signal?.aborted || deps.enabled?.() === false) {
      sendProblem(res, 'forbidden', '仅本机所有者可唤起桌面窗口。', '/dnotify/raise')
      return
    }
    if (!isDirectHostRequest(req)) {
      sendProblem(res, 'forbidden', '仅宿主本机可唤起桌面窗口。', '/dnotify/raise')
      return
    }
    if (deps.runtime() !== 'desktop') {
      sendEmpty(res, 204)
      return
    }
    const decision = deps.limiter.take(remoteKey(req), deps.now())
    if (!decision.allowed) {
      res.setHeader('retry-after', String(decision.retryAfterSec))
      sendProblem(res, 'rate-limited', '请求过于频繁。', '/dnotify/raise')
      return
    }
    const result = await deps.raiseWindow(
      () =>
        !res.destroyed &&
        !peer.signal?.aborted &&
        deps.enabled?.() !== false &&
        deps.runtime() === 'desktop',
    )
    if (!result.ok && result.reason === 'foreground-unconfirmed') {
      sendJson(res, 202, { focused: false, reason: result.reason })
      return
    }
    if (!result.ok) {
      sendProblem(res, 'server-busy', '桌面窗口暂不可唤起，请从任务栏打开。', '/dnotify/raise')
      return
    }
    sendEmpty(res, 204)
  }
}
