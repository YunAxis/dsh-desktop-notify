// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * `POST /dnotify/raise`: show the DSH Desktop window after a page-level click.
 *
 * Electron hides the window instead of destroying it when the user closes it,
 * and a renderer's `window.focus()` cannot show a hidden window. The click
 * still selects the session, but the user sees nothing. The page therefore
 * asks the host to run the shell's own `dsh://open` entrance, which the desktop
 * main process handles by restoring and focusing its primary window.
 *
 * The route is owner-authenticated, same-origin, and client-header gated; it
 * accepts no payload and opens one fixed URL. A web host is a no-op.
 */

import type { Runtime } from '../../shared/contract.ts'
import { DESKTOP_OPEN_URL } from '../desktop.ts'
import type { WebRouteLike } from '../dsh.ts'
import type { Launcher } from '../launcher.ts'
import type { RateLimiter } from '../rate-limit.ts'
import { remoteKey } from './admission.ts'
import { sendEmpty, sendProblem } from './http.ts'

/** Dependencies of the raise route. */
export interface RaiseRouteDeps {
  readonly launcher: Launcher
  readonly runtime: () => Runtime
  readonly limiter: RateLimiter
  readonly now: () => number
}

/** Build the desktop window raise handler. */
export function createRaiseHandler(deps: RaiseRouteDeps): WebRouteLike['handler'] {
  return async (req, res) => {
    // The page sends no body; drain it so the socket can be reused.
    req.resume()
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
    const result = await deps.launcher.open(DESKTOP_OPEN_URL)
    if (!result.ok) {
      sendProblem(res, 'server-busy', '桌面窗口暂不可唤起，请从任务栏打开。', '/dnotify/raise')
      return
    }
    sendEmpty(res, 204)
  }
}
