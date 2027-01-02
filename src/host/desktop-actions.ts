// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { randomBytes } from 'node:crypto'
import type { ClickTarget } from '../shared/target.ts'
import type { TokenService } from './token.ts'

const MAX_ACTIONS = 256
const WAKE_TIMEOUT_MS = 3_000

/** Keep the signed target out of Windows notification history and process arguments. */
export function createDesktopActions(token: TokenService) {
  const actions = new Map<string, string>()
  return {
    issue(origin: string, target: ClickTarget): string | null {
      // The static forwarder supports only a non-default, explicit IPv4 loopback port.
      if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin)) return null
      const port = Number(origin.slice(origin.lastIndexOf(':') + 1))
      if (port === 80 || port > 65535) return null
      if (origin !== token.audience || (target.kind !== 'session' && target.kind !== 'page'))
        return null
      const ticket = `ddnw1.${randomBytes(16).toString('hex')}`
      const capability = token.issue(target, undefined, 'windows-desktop')
      if (actions.size >= MAX_ACTIONS) {
        const oldest = actions.keys().next().value
        if (oldest !== undefined) actions.delete(oldest)
      }
      actions.set(ticket, capability)
      return `dsh-notify:${origin}/dnotify/activate?t=${ticket}`
    },
    // Expiry, reservation, replay and retry all use the same signed-token journal.
    lookup: (ticket: string) => actions.get(ticket),
    forget: (uri: string) => actions.delete(uri.slice(uri.lastIndexOf('=') + 1)),
    clear: () => actions.clear(),
  }
}

/** Wait for an attached desktop report, not for an arbitrary SSE connection. */
export function createDesktopWake(ready: () => boolean) {
  let finish: (() => void) | undefined
  let pending: Promise<void> | undefined
  let stopped = false
  return {
    wait(): Promise<void> {
      if (stopped || ready()) return Promise.resolve()
      pending ??= new Promise<void>((resolve) => {
        const timer = setTimeout(() => finish?.(), WAKE_TIMEOUT_MS)
        timer.unref()
        finish = () => {
          clearTimeout(timer)
          pending = undefined
          finish = undefined
          resolve()
        }
      })
      return pending
    },
    changed(): void {
      if (finish !== undefined && ready()) finish()
    },
    dispose(): void {
      stopped = true
      finish?.()
    },
  }
}
