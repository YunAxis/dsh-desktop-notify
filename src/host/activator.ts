// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Execute an activation plan after a click entrance admitted a token.
 *
 * The plan is decided once from the page snapshot. A delivery that fails
 * because the page vanished is reported, not retried on another channel: one
 * click must never open a window and deliver a notification.
 */

import { planActivation } from '../domain/activation.ts'
import type { ClickEntry, NavigateCommand, Runtime } from '../shared/contract.ts'
import { type ClickId, makeClickId } from '../shared/ids.ts'
import type { ClickTarget } from '../shared/target.ts'
import { DESKTOP_OPEN_URL } from './desktop.ts'
import type { LoggerLike } from './dsh.ts'
import type { DeepLink } from './entry-url.ts'
import { type Launcher, launchMayHaveEffect } from './launcher.ts'
import type { PageRegistry } from './page-registry.ts'
import type { SseHub } from './sse-channel.ts'

/** What the activation actually did. */
export type ActivationOutcome =
  | { readonly kind: 'ignored'; readonly clickId: ClickId }
  | {
      readonly kind: 'delivered'
      readonly clickId: ClickId
      readonly pageId: string
      /** Whether the desktop shell window was raised first. */
      readonly focused: boolean
    }
  | { readonly kind: 'opened'; readonly clickId: ClickId; readonly url: string }
  | { readonly kind: 'focused'; readonly clickId: ClickId }
  | {
      readonly kind: 'failed'
      readonly clickId: ClickId
      readonly reason: 'not-ready' | 'open-failed'
      /**
       * Whether something user-visible happened before the failure, such as
       * raising the desktop window. A retryable token must not be returned when
       * the activation already produced an effect.
       */
      readonly effective: boolean
    }

/** Dependencies of the activator. */
export interface ActivatorDeps {
  readonly registry: PageRegistry
  readonly hub: SseHub
  readonly deepLink: DeepLink
  readonly launcher: Launcher
  readonly now: () => number
  readonly log: LoggerLike
  readonly runtime: () => Runtime
  readonly makeClickId?: () => ClickId
}

/** The activation port the routes call. */
export interface Activator {
  activate(target: ClickTarget, entry: ClickEntry): Promise<ActivationOutcome>
}

/** Build the activator. */
export function createActivator(deps: ActivatorDeps): Activator {
  const makeId = deps.makeClickId ?? (() => makeClickId())

  const activate = async (target: ClickTarget, entry: ClickEntry): Promise<ActivationOutcome> => {
    const clickId = makeId()
    const desktop = deps.runtime() === 'desktop'
    // Web shares no trusted receiver with the host launcher. Open its target
    // on the host instead of navigating whichever remote browser is focused.
    const pages = desktop ? deps.registry.nativeDesktopPages() : []
    const decision = planActivation(target, pages, deps.now())
    if (decision.kind === 'ignore') return { kind: 'ignored', clickId }

    if (decision.kind === 'open-url') {
      const launched = await deps.launcher.open(decision.url)
      return launched.ok
        ? { kind: 'opened', clickId, url: decision.url }
        : {
            kind: 'failed',
            clickId,
            reason: 'open-failed',
            effective: launchMayHaveEffect(launched),
          }
    }

    if (decision.kind === 'open-deep-link' && desktop) {
      const raised = await deps.launcher.open(DESKTOP_OPEN_URL)
      return raised.ok
        ? { kind: 'focused', clickId }
        : {
            kind: 'failed',
            clickId,
            reason: 'open-failed',
            effective: launchMayHaveEffect(raised),
          }
    }

    // A malformed origin must fail before opening or raising any window.
    let link: string
    try {
      link = deps.deepLink(target)
    } catch {
      return { kind: 'failed', clickId, reason: 'open-failed', effective: false }
    }
    if (decision.kind === 'open-deep-link') {
      const launched = await deps.launcher.open(link)
      return launched.ok
        ? { kind: 'opened', clickId, url: link }
        : {
            kind: 'failed',
            clickId,
            reason: 'open-failed',
            effective: launchMayHaveEffect(launched),
          }
    }

    const command: NavigateCommand = { clickId, target, deepLink: link, atMs: deps.now() }
    let focused = false
    let raiseEffective = false
    if (desktop) {
      const raised = await deps.launcher.open(DESKTOP_OPEN_URL)
      focused = raised.ok
      raiseEffective = launchMayHaveEffect(raised)
    }
    try {
      if (!deps.hub.sendNavigate(decision.pageId, command)) {
        return { kind: 'failed', clickId, reason: 'not-ready', effective: raiseEffective }
      }
    } catch {
      return { kind: 'failed', clickId, reason: 'not-ready', effective: raiseEffective }
    }
    deps.log.info({ entry, pageId: decision.pageId, targetKind: target.kind }, 'click.delivered')
    return { kind: 'delivered', clickId, pageId: decision.pageId, focused }
  }

  return { activate }
}
