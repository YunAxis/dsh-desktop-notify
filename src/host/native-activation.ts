// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The Linux D-Bus activation callback, turned into an activation.
 *
 * The backend hands over the same loopback URL that Windows carries in a
 * toast, so both platforms share one admission shape: parse `?t=`, verify the
 * capability token, then run the same activator the HTTP routes use.
 */

import type { Runtime } from '../shared/contract.ts'
import type { ActivationOutcome, Activator } from './activator.ts'
import type { LoggerLike } from './dsh.ts'
import type { ClickRecord } from './ledger.ts'
import type { TokenService } from './token.ts'

/** Dependencies of the native activation callback. */
export interface NativeActivationDeps {
  readonly token: TokenService
  readonly runtime?: () => Runtime
  readonly activator: Activator
  readonly log: LoggerLike
  /** Diagnostic ledger sink; a native click is still a click. */
  readonly recordClick?: (row: ClickRecord) => void
  /** Clock seam for the diagnostic row; defaults to the real clock. */
  readonly now?: () => number
}

function resultOf(outcome: ActivationOutcome): ClickRecord['result'] {
  switch (outcome.kind) {
    case 'failed':
      return outcome.reason === 'not-ready' ? 'not-ready' : 'open-failed'
    case 'ignored':
      return 'no-window'
    case 'focused':
      return 'focused'
    case 'delivered':
      return 'dispatched'
    case 'opened':
      return 'navigated'
  }
}

/**
 * Build the callback the Linux backend invokes on `ActionInvoked`.
 *
 * The boolean result means "keep the notification-to-URL mapping for another
 * attempt". It is true only when the activation produced no effect and the
 * token reservation was returned (or was never consumed), so a later click of
 * the same still-visible notification can retry. A terminal success or an
 * already-effective click consumes the token and lets the backend forget it.
 */
export function createNativeActivation(
  deps: NativeActivationDeps,
): (url: string) => Promise<boolean> {
  return async (raw) => {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      deps.log.warn({ reason: 'url-invalid' }, 'click.native-rejected')
      return false
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      deps.log.warn({ reason: 'scheme-invalid' }, 'click.native-rejected')
      return false
    }
    const token = url.searchParams.get('t')
    if (token === null || token.length === 0) {
      deps.log.warn({ reason: 'token-missing' }, 'click.native-rejected')
      return false
    }
    if (raw !== `${deps.token.audience}/dnotify/activate?t=${encodeURIComponent(token)}`) {
      deps.log.warn({ reason: 'url-invalid' }, 'click.native-rejected')
      return false
    }
    const verified = deps.token.consume(
      token,
      undefined,
      deps.runtime?.() === 'desktop' ? 'linux-desktop' : 'linux-web',
    )
    if (!verified.ok) {
      deps.log.warn({ reason: verified.reason }, 'click.native-rejected')
      // A journal that is temporarily unavailable consumed nothing; the same
      // notification may be clicked again after the store recovers.
      return verified.reason === 'token-store-failed'
    }
    let outcome: Awaited<ReturnType<Activator['activate']>>
    try {
      outcome = await deps.activator.activate(verified.target, 'protocol')
    } catch {
      // The activator did not report whether anything was reached. Keep the
      // token spent: retrying an uncertain launch could open the target twice.
      deps.log.warn({ reason: 'activation-failed' }, 'click.native-rejected')
      return false
    }
    const retryable = outcome.kind === 'failed' && !outcome.effective
    if (outcome.kind === 'ignored' || retryable) {
      deps.token.release(verified.claims.jti)
    }
    deps.log.info(
      {
        kind: outcome.kind,
        ...(outcome.kind === 'failed' ? { reason: outcome.reason } : {}),
      },
      'click.native',
    )
    try {
      deps.recordClick?.({
        clickId: outcome.clickId,
        entry: 'protocol',
        result: resultOf(outcome),
        targetKind: verified.target.kind,
        pageId: outcome.kind === 'delivered' ? outcome.pageId : null,
        atMs: (deps.now ?? Date.now)(),
      })
    } catch {
      // Diagnostics must not turn an already performed click into a failure.
    }
    return retryable
  }
}
