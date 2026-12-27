// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { buildMcpFailureNotice } from '../domain/notification.ts'
import type { HostContext, LoggerLike } from './dsh.ts'
import { mcpServers } from './mcp-manager.ts'
import type { Notifier } from './notifier.ts'

const MAX_REPORTED = 256
const FIRST_PAGE_WAIT_MS = 5_000

interface McpNoticeOptions {
  readonly enabled: () => boolean
  readonly waitingForPage: () => boolean
  readonly notifier: Notifier
  readonly logger: LoggerLike
}

function notifyFailures(ctx: HostContext, options: McpNoticeOptions, reported: Set<string>): void {
  const servers = mcpServers(ctx)
  if (servers === undefined) return
  for (const name of reported) {
    if (!servers.has(name)) reported.delete(name)
  }
  for (const [name, status] of servers) {
    const notice = buildMcpFailureNotice(name, status)
    if (notice === null) {
      reported.delete(name)
      continue
    }
    if (reported.has(name) || reported.size >= MAX_REPORTED) continue
    reported.add(name)
    void options.notifier.notify(notice).catch(() => {
      options.logger.error({ kind: notice.kind }, 'notification.failed')
    })
  }
}

/** Read the current inventory once per burst, not the event payload. Authorization
 * updates may repeat a status, and removed servers still emit cleanup failures. */
export function startMcpNotices(ctx: HostContext, options: McpNoticeOptions): () => void {
  const reported = new Set<string>()
  let timer: NodeJS.Timeout | undefined
  let enabled = false
  let queued = false
  let disposed = false

  const active = () => !disposed && timer === undefined && options.enabled()
  const wake = (): void => {
    if (queued || !active()) return
    queued = true
    queueMicrotask(() => {
      queued = false
      if (active()) notifyFailures(ctx, options, reported)
    })
  }

  const clearWait = (): void => {
    clearTimeout(timer)
    timer = undefined
  }
  const release = (): void => {
    clearWait()
    wake()
  }
  const pageReported = (): void => {
    if (timer !== undefined && !options.waitingForPage()) release()
  }

  const configure = (): void => {
    if (disposed) return
    const next = options.enabled()
    if (enabled === next) {
      pageReported()
      return
    }
    enabled = next
    if (!enabled) {
      clearWait()
      reported.clear()
    } else if (options.waitingForPage()) {
      // Check failures predating this mount when the first browser receiver is ready.
      timer = setTimeout(release, FIRST_PAGE_WAIT_MS)
      timer.unref?.()
    } else wake()
  }

  ctx.effect(() => {
    const offStatus = ctx.on('mcp-manager/status', wake, { global: true })
    const offSettings = ctx.on('loader/volatile-update', configure)
    configure()
    return () => {
      disposed = true
      clearWait()
      reported.clear()
      offSettings()
      offStatus()
    }
  }, 'dsh-desktop-notify: MCP connection failures')
  return pageReported
}
