// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { SwWindowClient } from './sw-types.ts'

/** One private channel per document, used for the probe and for at most one target. */
export interface ReadyWindow {
  readonly window: SwWindowClient
  readonly channel: MessagePort
}

const MAX_CANDIDATES = 8
const PROBE_MS = 250
const PREFERENCE_MS = 24

function candidate(window: SwWindowClient, origin: string): boolean {
  if (window.frameType === 'nested' || window.frameType === 'none') return false
  try {
    const url = new URL(window.url)
    return url.origin === origin && url.pathname === '/' && !url.username && !url.password
  } catch {
    return false
  }
}

/**
 * A focused root could be a login page, a suspended tab or an older plugin.
 * Probe concurrently without disclosing the target. Give a preferred tab a
 * short head start once any tab is ready. An explicit refusal rules out a
 * cold launch when there is no willing recipient.
 */
export function selectWindow(
  windows: readonly SwWindowClient[],
  origin: string,
  signal: AbortSignal,
): Promise<ReadyWindow | 'blocked' | undefined> {
  const candidates: SwWindowClient[] = []
  for (const window of windows) {
    if (!candidate(window, origin)) continue
    if (window.focused && !candidates[0]?.focused) candidates.unshift(window)
    else if (candidates.length < MAX_CANDIDATES) candidates.push(window)
    if (candidates.length > MAX_CANDIDATES) candidates.pop()
    if (candidates.length === MAX_CANDIDATES && candidates[0]?.focused) break
  }
  if (signal.aborted || !candidates.length) return Promise.resolve(undefined)

  return new Promise((resolve) => {
    const probes: ReadyWindow[] = []
    let remaining = candidates.length
    let best = remaining
    let blocked = false
    let preference: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      const selected = signal.aborted ? undefined : probes[best]
      clearTimeout(deadline)
      clearTimeout(preference)
      signal.removeEventListener('abort', finish)
      for (const probe of probes) {
        probe.channel.onmessage = null
        if (probe !== selected) probe.channel.close()
      }
      resolve(selected ?? (blocked ? 'blocked' : undefined))
    }
    const deadline = setTimeout(finish, PROBE_MS)
    signal.addEventListener('abort', finish, { once: true })
    for (const window of candidates) {
      let channel: MessageChannel | undefined
      try {
        channel = new MessageChannel()
        const { port1, port2 } = channel
        const index = probes.push({ window, channel: port1 }) - 1
        port1.onmessage = ({ data }) => {
          port1.onmessage = null
          if (data === 'ready') best = Math.min(best, index)
          if (data === 'blocked') blocked = true
          remaining -= 1
          if (remaining === 0 || best === 0) finish()
          else if (data === 'ready') preference ??= setTimeout(finish, PREFERENCE_MS)
        }
        window.postMessage('ddn:probe', [port2])
      } catch {
        channel?.port1.close()
        channel?.port2.close()
        remaining -= 1
      }
    }
    if (remaining === 0) finish()
  })
}
