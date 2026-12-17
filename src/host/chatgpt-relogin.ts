// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { randomBytes } from 'node:crypto'
import { buildChatGptReloginNotice } from '../domain/notification.ts'
import type { ChatGptCheck, ChatGptReloginReport } from '../shared/contract.ts'
import type { HostContext, LoggerLike } from './dsh.ts'
import type { Notifier } from './notifier.ts'

const ACCOUNT_RECORD = 'chatgpt-sub/session'
const ACCOUNT_REFERENCE = 'CHATGPT_SIWC_TOKEN'
const SETTLE_MS = 200
const CHECK_TTL_MS = 8_000
const MAX_STATUS_AGE_MS = 60_000

interface CheckRecipient {
  readonly pageId: string
  readonly peerId: string
  readonly isCurrent: () => boolean
}

interface PendingCheck extends ChatGptCheck, CheckRecipient {
  readonly until: number
}

interface ReloginDeps {
  readonly enabled: () => boolean
  readonly request: (check: ChatGptCheck) => CheckRecipient | null
  readonly notifier: Notifier
  readonly logger: LoggerLike
  readonly now: () => number
}

/** A credential event requests verification; it is never a login verdict. */
export function createChatGptRelogin(deps: ReloginDeps) {
  let pending: PendingCheck | null = null
  let debounce: ReturnType<typeof setTimeout> | null = null
  let lastNotifiedAt = 0
  let disposed = false

  const clear = (): void => {
    if (debounce !== null) clearTimeout(debounce)
    debounce = null
    pending = null
  }

  const wake = (): void => {
    if (disposed || !deps.enabled()) {
      clear()
      return
    }
    if (debounce !== null) return
    if (pending !== null && pending.until > deps.now() && pending.isCurrent()) return
    // The account plugin first changes credentials and then publishes status.
    debounce = setTimeout(() => {
      debounce = null
      if (disposed || !deps.enabled()) {
        pending = null
        return
      }
      const check = { checkId: randomBytes(16).toString('hex') }
      const recipient = deps.request(check)
      pending =
        recipient === null ? null : { ...check, ...recipient, until: deps.now() + CHECK_TTL_MS }
    }, SETTLE_MS)
  }

  const dispose = (): void => {
    disposed = true
    clear()
  }

  return {
    start(ctx: HostContext): void {
      ctx.effect(() => {
        const offRecord = ctx.on(
          'credentials/record-updated',
          (key) => {
            if (key === ACCOUNT_RECORD) wake()
          },
          { global: true },
        )
        const offReference = ctx.on(
          'credentials/reference-updated',
          (ref) => {
            if (ref === ACCOUNT_REFERENCE) wake()
          },
          { global: true },
        )
        // The owning loader fiber emits after updating the volatile setting.
        const offSettings = ctx.on('loader/volatile-update', () => {
          if (!deps.enabled()) clear()
        })
        return () => {
          offSettings()
          offReference()
          offRecord()
          dispose()
        }
      }, 'dsh-desktop-notify: ChatGPT relogin')
    },
    report(report: ChatGptReloginReport, peerId: string): void {
      if (disposed || !deps.enabled()) {
        clear()
        return
      }
      const now = deps.now()
      const check = pending
      if (check === null || check.until <= now || !check.isCurrent()) {
        pending = null
        return
      }
      if (
        report.checkId !== check.checkId ||
        report.pageId !== check.pageId ||
        peerId !== check.peerId
      )
        return
      // One authenticated stream gets one reply. The timestamp originates at the
      // start of the upstream sync and only deduplicates repeated confirmations.
      pending = null
      if (
        report.lastSyncAt <= lastNotifiedAt ||
        report.lastSyncAt > now ||
        now - report.lastSyncAt > MAX_STATUS_AGE_MS
      )
        return
      lastNotifiedAt = report.lastSyncAt
      void deps.notifier.notify(buildChatGptReloginNotice()).catch((error: unknown) => {
        deps.logger.error(
          { kind: 'chatgpt-relogin', error: error instanceof Error ? error.name : 'unknown' },
          'notification.failed',
        )
      })
    },
    dispose,
  }
}

export type ChatGptRelogin = ReturnType<typeof createChatGptRelogin>
