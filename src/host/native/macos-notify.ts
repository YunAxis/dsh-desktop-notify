// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { accessSync, constants } from 'node:fs'
import {
  type BackendResult,
  currentBody,
  type NotificationBackend,
  type NotificationItem,
  WITHDRAWN,
} from './backend.ts'
import { createSpawnRunner, type NativeProcessRunner } from './process-runner.ts'

const OSASCRIPT = '/usr/bin/osascript'
const MAX_ACTIVE = 3
// Leave 250 ms of the native delivery budget for child-process cleanup.
const TIMEOUT_MS = 1_750

// DSH's Host runs as a Node child and cannot call Electron's main-process API.
// Keep the program fixed. Only the two display strings travel over stdin.
const DISPLAY = `
ObjC.import('Foundation')
var input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
var text = $.NSString.alloc.initWithDataEncoding(input, $.NSUTF8StringEncoding)
var message = JSON.parse(ObjC.unwrap(text))
var app = Application.currentApplication()
app.includeStandardAdditions = true
app.displayNotification(message.body, { withTitle: message.title, soundName: 'Glass' })
`

function canExecute(): boolean {
  try {
    accessSync(OSASCRIPT, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Display-only fallback for a local macOS Desktop host. The renderer owns clicks. */
export function createMacOSBackend(
  runner: NativeProcessRunner = createSpawnRunner(),
  available: () => boolean = canExecute,
): NotificationBackend {
  const controller = new AbortController()
  const { signal } = controller
  const active = new Set<Promise<BackendResult>>()
  let missing = false

  async function display({ title, body }: NotificationItem): Promise<BackendResult> {
    try {
      const result = await runner.run(
        {
          file: OSASCRIPT,
          args: ['-l', 'JavaScript', '-e', DISPLAY],
          stdin: JSON.stringify({ title, body }),
          timeoutMs: TIMEOUT_MS,
        },
        signal,
      )
      if (signal.aborted || result.kind === 'cancelled') return { ok: false, reason: 'disposed' }
      if (result.kind === 'ok') return { ok: true }
      if (result.kind === 'overloaded') return { ok: false, reason: 'helper-busy' }
      if (result.kind === 'timeout') return { ok: false, reason: 'helper-timeout' }
    } catch {
      // A child-process error may include output. Only expose fixed reasons.
    }
    return { ok: false, reason: 'helper-failed' }
  }

  return {
    kind: 'macos-osascript',
    clickStatus: () => 'unsupported',
    async probe() {
      if (signal.aborted) return false
      missing = !available()
      return !missing
    },
    unavailable: () => (signal.aborted ? 'disposed' : missing ? 'helper-unavailable' : null),
    async show(item, refresh) {
      if (signal.aborted) return { ok: false, reason: 'disposed' }
      if (active.size >= MAX_ACTIVE) return { ok: false, reason: 'helper-busy' }
      const body = currentBody(item, refresh)
      if (body === null) return WITHDRAWN
      if (!item.title.trim() && !body.trim()) return { ok: false, reason: 'text-empty' }
      if (item.title.includes('\0') || body.includes('\0'))
        return { ok: false, reason: 'text-invalid' }
      const pending = display({ ...item, body })
      active.add(pending)
      try {
        return await pending
      } finally {
        active.delete(pending)
      }
    },
    async dispose() {
      controller.abort()
      await Promise.allSettled(active)
    },
  }
}
