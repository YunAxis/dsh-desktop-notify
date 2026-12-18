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

function watchingPages(input: SilenceInput): readonly DeliveryPage[] {
  if (input.mode === 'never') return []
  const ids = input.sessionIds ?? (input.sessionId === null ? [] : [input.sessionId])
  return input.pages.filter(
    (page) =>
      page.focusGateEnabled !== false &&
      page.focused &&
      isFresh(page, input.now) &&
      (input.mode === 'tab' || (page.sessionId !== null && ids.includes(page.sessionId))),
  )
}

/** The reason to withhold a notification for these pages, or `null` to send it. */
export function silenceReason(input: SilenceInput): SilenceReason | null {
  if (watchingPages(input).length === 0) return null
  return input.mode === 'tab' ? 'watching-tab' : 'watching-session'
}

/** Only pages sharing a receiver can speak for one another's attention. */
export function silencedReceivers(input: SilenceInput): ReadonlySet<string> {
  return new Set(watchingPages(input).map(receiverKey))
}
