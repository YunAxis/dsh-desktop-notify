// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { z } from 'zod'
import type { HostContext } from './dsh.ts'

// Only project the manager's public identifiers and status codes. Its diagnostics
// and OAuth views can contain URLs, local paths and credential material.
const Server = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
  configured: z.literal(true),
  status: z.object({ state: z.string(), reason: z.string().optional() }),
})

type McpStatus = z.infer<typeof Server>['status']

/** Snapshot without probing. Removed servers may still have a cleanup record. */
export function mcpServers(ctx: HostContext): ReadonlyMap<string, McpStatus> | undefined {
  try {
    const manager = ctx.get('mcpManager')
    if (typeof manager !== 'object' || manager === null || !('list' in manager)) return
    if (typeof manager.list !== 'function') return
    const rows: unknown = manager.list()
    if (!Array.isArray(rows)) return
    const servers = new Map<string, McpStatus>()
    for (const row of rows) {
      const parsed = Server.safeParse(row)
      if (parsed.success) servers.set(parsed.data.name, parsed.data.status)
    }
    return servers
  } catch {
    return undefined
  }
}
