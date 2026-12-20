// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Silence policy: do not notify about what the user is already looking at.
 *
 * Three modes are supported. `session` silences only the session on screen,
 * `tab` silences every message while any DSH page is focused, `never` never
 * silences. A page without a session id cannot silence `session` mode: there
 * is no evidence the user is reading that conversation.
 */

import type { SilenceMode } from '../shared/kinds.ts'
import { type DeliveryPage, isFresh, receiverKey } from './page-selection.ts'

export type { SilenceMode } from '../shared/kinds.ts'

/** Why a notification was withheld. */
export type SilenceReason = 'watching-session' | 'watching-tab'

/** Inputs of one silence decision. */
export interface SilenceInput {
  readonly mode: SilenceMode
  /** Session the notification belongs to; `null` when it has none. */
  readonly sessionId: string | null
  /** Sessions that may silence; takes precedence over `sessionId`. */
  readonly sessionIds?: readonly string[]
  readonly pages: readonly DeliveryPage[]
  readonly now: number
}

function attentionMatcher(input: SilenceInput): ((page: DeliveryPage) => boolean) | undefined {
  const { mode, now, sessionId, sessionIds } = input
  const noSession = sessionIds === undefined ? sessionId === null : sessionIds.length === 0
  if (mode === 'never' || (mode === 'session' && noSession)) return undefined
  return (page) =>
    page.focusGateEnabled !== false &&
    page.focused &&
    isFresh(page, now) &&
    (mode === 'tab' ||
      (page.sessionId !== null &&
        (sessionIds?.includes(page.sessionId) ?? page.sessionId === sessionId)))
}

/** A native destination only honors attention from its own Desktop surface. */
export function silenceReason(input: SilenceInput, desktopOnly = false): SilenceReason | null {
  const matches = attentionMatcher(input)
  if (
    matches === undefined ||
    !input.pages.some((page) => (!desktopOnly || page.hostDesktop === true) && matches(page))
  ) {
    return null
  }
  return input.mode === 'tab' ? 'watching-tab' : 'watching-session'
}

/** Group attention once; a receiver with no fresh watcher needs no set. */
export function mutedReceiverOf(
  input: SilenceInput,
): ((page: DeliveryPage) => boolean) | undefined {
  const matches = attentionMatcher(input)
  if (matches === undefined) return undefined
  if (input.pages.length <= 1) return matches
  // Keep access classes separate without building a prefixed string for every page.
  let local: Set<string> | undefined
  let remote: Set<string> | undefined
  for (const page of input.pages) {
    if (!matches(page)) continue
    if (page.access === 'local') {
      local ??= new Set()
      local.add(receiverKey(page))
    } else {
      remote ??= new Set()
      remote.add(receiverKey(page))
    }
  }
  if (local === undefined && remote === undefined) return undefined
  // Storage may fail on only one page of a shared browser. Its override has
  // precedence over even a focused sibling; never suppress that destination.
  return (page) =>
    page.focusGateEnabled !== false &&
    (page.access === 'local' ? local : remote)?.has(receiverKey(page)) === true
}
