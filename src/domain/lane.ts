// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** A notification takes at most one channel; attention is scoped to its receiver. */

import type { Runtime } from '../shared/contract.ts'
import {
  type DeliveryPage,
  deliveryRefusal,
  type PageRefusal,
  pickDeliveryPage,
  receiverKey,
} from './page-selection.ts'
import {
  type SilenceMode,
  type SilenceReason,
  silencedReceivers,
  silenceReason,
} from './silence.ts'

/** The one channel a notification takes. */
export type Lane =
  | { readonly kind: 'browser'; readonly pageId: string }
  | { readonly kind: 'native'; readonly reason: NativeReason }
  | { readonly kind: 'silent'; readonly reason: SilenceReason }
  | {
      readonly kind: 'blocked'
      readonly reason: 'remote-native-blocked'
      readonly cause: NativeReason
    }

/** Why a notification took the native channel. */
export type NativeReason = PageRefusal | 'browser-disabled' | 'desktop-no-page'

/** Inputs of one lane decision. */
export interface LaneInput {
  readonly runtime: Runtime
  /** Session the notification belongs to. */
  readonly sessionId: string | null
  /** Additional sessions that may silence; the external API can pass several. */
  readonly sessionIds?: readonly string[]
  readonly mode: SilenceMode
  /** Whether an attached page may receive a browser notification. */
  readonly browser: boolean
  readonly pages: readonly DeliveryPage[]
  /** The deployment or prior traffic precludes a host-native destination. */
  readonly nativeFallbackBlocked?: boolean
  readonly now: number
}

function nativeLane(input: LaneInput, reason: NativeReason): Lane {
  // An owner role or a second local page cannot attest the event's audience.
  // An unknown listener and a lost remote stream are not local authority.
  if (input.nativeFallbackBlocked === true || input.pages.some((page) => page.access !== 'local')) {
    return { kind: 'blocked', reason: 'remote-native-blocked', cause: reason }
  }
  // A browser's focus does not establish attention at the native destination.
  // Only the local Desktop shell has an explicit relation to that surface.
  if (input.runtime === 'desktop') {
    const watching = silenceReason({
      ...input,
      pages: input.pages.filter((page) => page.hostDesktop === true),
    })
    if (watching !== null) return { kind: 'silent', reason: watching }
    if (reason === 'no-page') return { kind: 'native', reason: 'desktop-no-page' }
  }
  return { kind: 'native', reason }
}

/** Choose one eligible page outside muted receivers; never broadcast or spill after silence. */
export function decideLane(input: LaneInput): Lane {
  if (!input.browser) return nativeLane(input, 'browser-disabled')
  const preferred = pickDeliveryPage(input.pages, input.now)
  if (preferred === undefined) return nativeLane(input, deliveryRefusal(input.pages))

  const muted = silencedReceivers(input)
  const page = muted.has(receiverKey(preferred))
    ? pickDeliveryPage(
        input.pages.filter((candidate) => !muted.has(receiverKey(candidate))),
        input.now,
      )
    : preferred
  if (page !== undefined) return { kind: 'browser', pageId: page.pageId }
  return { kind: 'silent', reason: input.mode === 'tab' ? 'watching-tab' : 'watching-session' }
}
