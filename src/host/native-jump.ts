// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { randomBytes } from 'node:crypto'
import { isLive } from '../domain/page-selection.ts'
import { type JumpBrowser, NATIVE_JUMP_WINDOW_MS } from '../shared/contract.ts'
import { isPageId } from '../shared/ids.ts'
import type { ClickTarget } from '../shared/target.ts'
import type { PageRegistry } from './page-registry.ts'
import type { SseHub } from './sse-channel.ts'

export interface PendingJump {
  readonly marker: string
  current(): boolean
  finish(selected: boolean): void
}

export interface NativeJump {
  readonly browser: JumpBrowser
  current(): boolean
  begin(): PendingJump | null
}

/** Freeze the recipient at display time. An ambiguous receiver never becomes a broadcast. */
export function bindNativeJump(
  registry: PageRegistry,
  hub: SseHub,
  target: ClickTarget,
  allowed: () => boolean,
  now: () => number,
): NativeJump | undefined {
  if (target.kind !== 'session' && (target.kind !== 'page' || target.page === 'settings-plugins'))
    return
  const at = now()
  const pages = registry
    .deliveryPages()
    .filter((p) => p.access === 'local' && !p.hostDesktop && p.streams > 0 && isLive(p, at))
  const matches =
    target.kind === 'session' ? pages.filter((p) => p.sessionId === target.sessionId) : []
  const candidates = matches.length > 0 ? matches : pages
  const [page, next] = candidates
    .slice()
    .sort(
      (a, b) =>
        Number(b.focused) - Number(a.focused) || (b.attentionMs ?? 0) - (a.attentionMs ?? 0),
    )
  if (
    !page?.receiverId ||
    candidates.some((p) => p.receiverId !== page.receiverId) ||
    (next && next.focused === page.focused && (next.attentionMs ?? 0) === (page.attentionMs ?? 0))
  )
    return
  if (!isPageId(page.pageId)) return
  const { pageId, receiverId } = page
  const boundTarget = { ...target }
  const channel = hub.jumpChannel(pageId)
  if (!channel) return
  function current() {
    try {
      if (!allowed() || !channel?.current() || registry.jumpReceiver(pageId) !== receiverId)
        return false
      const recipient = registry.get(pageId)
      return recipient !== undefined && isLive(recipient, now())
    } catch {
      // A retiring origin or settings provider must not authorize a late click.
      return false
    }
  }
  if (!current()) return
  let used = false
  return {
    browser: channel.browser,
    current,
    begin() {
      if (used || !current()) return null
      used = true
      const marker = randomBytes(16).toString('hex')
      const atMs = now()
      if (!channel.send({ step: 'mark', marker, atMs })) return null
      let finished = false
      const valid = () => {
        if (finished || !current()) return false
        const elapsed = now() - atMs
        return elapsed >= 0 && elapsed < NATIVE_JUMP_WINDOW_MS
      }
      return {
        marker,
        current: valid,
        finish(selected) {
          if (finished) return
          const open = selected && valid()
          finished = true
          if (open && channel.send({ step: 'open', marker, atMs, target: boundTarget })) return
          channel.send({ step: 'cancel', marker, atMs })
        },
      }
    },
  }
}
